"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-adaptive-thermostat — a local climate processor for the TRVs and air
// conditioners you already have. It finds each unit's room from the hub's
// device graph, corrects the setpoint from that room's sensors, plans with the
// hub's weather and daily forecast (mild-weather heating drop, pre-cooling,
// mild forecast cooling) and pauses on open contacts or when nobody is home.
// Clean-room reimplementation of the idea, not of any upstream source. No
// hardware, no cloud, no polling.

const STATUS_ID = "doimus-adaptive-thermostat";
const WEATHER_ID = "weather-core";
const FORECAST_ID = "weather-core-forecast-1";
const TARGET_KEY = "target_temp";
const POWER_KEY = "heating_state";
const AC_TYPE = "air_conditioner";
const AC_MIN_TEMP = 16;
const AC_MAX_TEMP = 32;

// Only `on` is writable: everything else on the status card is a readout.
// metadata.ui rows of type "value" are read-only and need no capability.
const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "target_temp", label: "Room target", format: "celsius" },
        { type: "value", key: "temperature", label: "Average room", format: "celsius" },
        { type: "value", key: "outdoor_temp", label: "Outside", format: "celsius" },
        { type: "value", key: "forecast_high", label: "Forecast high", format: "celsius" },
        { type: "table", key: "room_rows", label: "Room by room" },
        {
          type: "button",
          key: "adaptive.away.confirm",
          label: "Switch to Away",
          invoke: "action",
          primary: true,
          visible_when: { state_key: "away_pending", equals: true },
        },
      ],
    },
  ],
};

const clockFormatters = new Map();

let state = null;

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Adaptive Thermostat] ${message}`);
  }
}

function notify(current, body, options) {
  if (!current || !current.cfg.notify) return;
  if (typeof current.api.notify !== "function") return;
  current.api.notify("Adaptive Thermostat", body, { deviceId: STATUS_ID }, options);
}

function stateFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, "doimus-adaptive-thermostat.json");
}

function readSaved() {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    return {
      enabled: typeof saved.enabled === "boolean" ? saved.enabled : true,
      prewarmUntil: Number.isFinite(saved.prewarmUntil) ? saved.prewarmUntil : 0,
      peopleZeroSince: Number.isFinite(saved.peopleZeroSince) ? saved.peopleZeroSince : 0,
      awayPromptedFor: Number.isFinite(saved.awayPromptedFor) ? saved.awayPromptedFor : 0,
      awayConfirmedFor: Number.isFinite(saved.awayConfirmedFor) ? saved.awayConfirmedFor : 0,
    };
  } catch {
    return {
      enabled: true,
      prewarmUntil: 0,
      peopleZeroSince: 0,
      awayPromptedFor: 0,
      awayConfirmedFor: 0,
    };
  }
}

function writeSaved(current) {
  const file = stateFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      enabled: current.enabled,
      prewarmUntil: current.prewarmUntil,
      peopleZeroSince: current.peopleZeroSince,
      awayPromptedFor: current.awayPromptedFor,
      awayConfirmedFor: current.awayConfirmedFor,
    }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the plugin state: ${error.message}`);
  }
}

// ── Config ───────────────────────────────────────────────────────────────────

function num(value, fallback) {
  if (value === "" || value == null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const temperature = (value) => num(value, null);

function average(values) {
  const numbers = values.filter((v) => Number.isFinite(v));
  if (!numbers.length) return null;
  const sum = numbers.reduce((total, value) => total + value, 0);
  return Math.round((sum / numbers.length) * 100) / 100;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const lo = num(cfg.min_correction_c, -3);
  const hi = num(cfg.max_correction_c, 3);
  const step = num(cfg.setpoint_step_c, 0.5);
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    target: clamp(num(cfg.target_temperature_c, 21), 5, 35),
    coolingTarget: temperature(cfg.cooling_target_c),
    precoolTarget: clamp(num(cfg.precool_target_c, 23), 5, 35),
    mildOutside: clamp(num(cfg.mild_outside_c, 15), 0, 35),
    mildDrop: clamp(num(cfg.mild_drop_c, 2), 0, 8),
    hotForecast: clamp(num(cfg.hot_forecast_c, 28), 15, 50),
    precoolStart: parseClock(cfg.precool_start || "14:00"),
    precoolEnd: parseClock(cfg.precool_end || "17:00"),
    timezone: String(cfg.timezone || "").trim() || defaultTz,
    minCorrection: Math.min(lo, hi),
    maxCorrection: Math.max(lo, hi),
    step: step > 0 ? step : 0.5,
    valveLead: clamp(num(cfg.valve_lead_c, 1), 0, 5),
    valveDrop: clamp(num(cfg.valve_drop_c, 0.5), 0, 5),
    intervalMs: Math.max(10, num(cfg.interval_seconds, 60)) * 1000,
    overrideMs: Math.max(0, num(cfg.override_minutes, 30)) * 60000,
    echoTolerance: Math.max(0, num(cfg.echo_tolerance_c, 0.25)),
    deadband: Math.max(0, num(cfg.setpoint_deadband_c, 0.5)),
    minWriteIntervalMs: Math.max(0, num(cfg.min_setpoint_interval_minutes, 10)) * 60000,
    windowOpenDelayMs: Math.max(0, num(cfg.window_open_delay_minutes, 5)) * 60000,
    followPresence: cfg.follow_presence === true || cfg.follow_presence === "true",
    awayPromptMs: Math.max(0, num(cfg.away_prompt_minutes, 15)) * 60000,
    awayAutoMs: Math.max(1, num(cfg.away_auto_hours, 12)) * 3600000,
    awayMode: cfg.away_mode === "off" ? "off" : "eco",
    awayTarget: clamp(num(cfg.away_temperature_c, 16), 5, 35),
    awayCoolingTarget: clamp(num(cfg.away_cooling_target_c, 28), 5, 35),
    prewarmMs: Math.max(1, num(cfg.prewarm_minutes, 60)) * 60000,
    notify: cfg.notify !== false,
  };
}

function localMinutes(now, timezone) {
  try {
    let formatter = clockFormatters.get(timezone);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      clockFormatters.set(timezone, formatter);
    }
    const parts = formatter.formatToParts(new Date(now));
    const hour = Number(parts.find((part) => part.type === "hour").value) % 24;
    const minute = Number(parts.find((part) => part.type === "minute").value);
    return hour * 60 + minute;
  } catch {
    const date = new Date(now);
    return date.getHours() * 60 + date.getMinutes();
  }
}

function inPrecoolWindow(now, cfg) {
  if (cfg.precoolStart === null || cfg.precoolEnd === null) return false;
  const minutes = localMinutes(now, cfg.timezone);
  if (cfg.precoolStart <= cfg.precoolEnd) {
    return minutes >= cfg.precoolStart && minutes < cfg.precoolEnd;
  }
  return minutes >= cfg.precoolStart || minutes < cfg.precoolEnd;
}

// ── Mirror and room inference ────────────────────────────────────────────────

// Snapshot devices carry `id`, live events carry `deviceId`. Both are folded
// into one local map; the algorithm never asks the hub for a device.
function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id) return;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], values: {}, virtual: false, personId: "" };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) {
    entry.virtual = Boolean(device.metadata.virtual);
  }
  if (device.metadata && typeof device.metadata.person_id === "string") {
    entry.personId = device.metadata.person_id;
  }
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    entry.values = { ...entry.values, ...device.state };
  }
}

function reports(entry, key) {
  return entry.capabilities.includes(key) || entry.values[key] !== undefined;
}

function isValveCandidate(entry) {
  return !entry.virtual && entry.type !== AC_TYPE && [TARGET_KEY, "temperature", "min_target_temp"]
    .every((key) => entry.capabilities.includes(key));
}

function isWarmer(entry) {
  return isValveCandidate(entry) && entry.capabilities.includes(POWER_KEY);
}

function powerKeyFor(entry) {
  if (entry.capabilities.includes("on")) return "on";
  if (entry.capabilities.includes("heating_mode")) return "heating_mode";
  if (entry.capabilities.includes(POWER_KEY)) return POWER_KEY;
  return null;
}

function isAirConditionerCandidate(entry) {
  return !entry.virtual && entry.type === AC_TYPE &&
    entry.capabilities.includes(TARGET_KEY) &&
    entry.capabilities.includes("temperature") &&
    powerKeyFor(entry) !== null;
}

function isAirConditionerWithoutControl(entry) {
  return !entry.virtual && entry.type === AC_TYPE &&
    entry.capabilities.includes(TARGET_KEY) &&
    entry.capabilities.includes("temperature") &&
    powerKeyFor(entry) === null;
}

function truthyOn(value) {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  return null;
}

function powerIsOn(key, value) {
  if (value === undefined || value === null) return null;
  if (key === "on") return truthyOn(value);
  const n = Number(value);
  return Number.isFinite(n) ? n !== 0 : null;
}

// Air conditioner modes follow the shared numbering of the local Daikin and
// Onecta plugins (`mode`: 1 fan, 2 heat, 3 cool, 6 auto, 7 dry) and Google
// Nest's `heating_mode` (0 off, 1 heat, 2 cool, 3 heat&cool, 4 eco).
function acInfo(entry, powerKey) {
  const values = entry.values || {};
  const has = (key) => entry.capabilities.includes(key);
  const heatingMode = has("heating_mode") && values.heating_mode != null
    ? Number(values.heating_mode)
    : null;
  const nativeMode = has("mode") && values.mode != null ? Number(values.mode) : null;
  let cooling = false;
  let skipSetpoint = false;
  let modeLabel = "";
  if (heatingMode !== null) {
    cooling = heatingMode === 2;
    if (heatingMode === 0) {
      skipSetpoint = true;
      modeLabel = "off";
    } else if (heatingMode === 4) {
      skipSetpoint = true;
      modeLabel = "eco";
    } else if (heatingMode === 3 && values.target_temp_low !== undefined &&
        values.target_temp_high !== undefined) {
      skipSetpoint = true;
      modeLabel = "auto range";
    }
  } else if (nativeMode !== null) {
    cooling = nativeMode === 3;
    if (nativeMode === 1) {
      skipSetpoint = true;
      modeLabel = "fan only";
    } else if (nativeMode === 7) {
      skipSetpoint = true;
      modeLabel = "dry";
    }
  } else if (has(POWER_KEY) && values[POWER_KEY] != null) {
    cooling = Number(values[POWER_KEY]) === 2;
  }
  const isOn = powerIsOn(powerKey, values[powerKey]);
  return { cooling, skipSetpoint, modeLabel, isOn, modeNum: heatingMode };
}

function isRoomSensor(entry) {
  return !entry.virtual && !entry.capabilities.includes(TARGET_KEY) && reports(entry, "temperature");
}

function isContact(entry) {
  return !entry.virtual && reports(entry, "contact");
}

// Mirrors the hub's presence aggregator: only presence feeders count, so the
// away option cannot trip on a home that has no presence sensors at all.
function isPresenceFeeder(entry) {
  return entry.capabilities.includes("occupancy") &&
    (entry.capabilities.includes("presence_feeder") ||
      entry.capabilities.includes("rssi") || Boolean(entry.personId));
}

// 0 when nobody is home, null when the option is off or the count is unknown.
function peopleHomeCount(current) {
  if (!current.cfg.followPresence) return null;
  const all = [...current.mirror.values()];
  if (!all.some(isPresenceFeeder)) return null;
  let known = false;
  let count = 0;
  for (const entry of all.filter((candidate) => candidate.capabilities.includes("people_home"))) {
    const raw = entry.values.people_home;
    if (raw === undefined || raw === null) continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    known = true;
    count += n;
  }
  return known ? count : null;
}

function clearZeroSession(current) {
  if (!current.peopleZeroSince && !current.awayPromptedFor && !current.awayConfirmedFor) return;
  current.peopleZeroSince = 0;
  current.awayPromptedFor = 0;
  current.awayConfirmedFor = 0;
  writeSaved(current);
}

// With notifications disabled there is no confirmation button to answer, so
// the prompt window becomes the automatic-Away delay instead of 12 hours.
function effectiveAwayAutoMs(current) {
  return current.cfg.notify ? current.cfg.awayAutoMs : current.cfg.awayPromptMs;
}

function awayIsActive(current) {
  if (peopleHomeCount(current) !== 0 || !current.peopleZeroSince) return false;
  if (current.awayConfirmedFor === current.peopleZeroSince) return true;
  return Number(current.now()) - current.peopleZeroSince >= effectiveAwayAutoMs(current);
}

function labelFor(entry) {
  return [entry.room, entry.name || entry.id].filter(Boolean).join(" · ");
}

// One group per warmer. The room comes only from the hub's own device
// assignment; every temperature sensor and contact in that room joins the
// group. Device names are never used.
function buildGroups(current) {
  const all = [...current.mirror.values()];
  const trvCandidates = all.filter(isValveCandidate);
  const warmers = trvCandidates.filter(isWarmer);
  const airConditioners = all.filter(isAirConditionerCandidate);
  const controllers = [...warmers, ...airConditioners];
  const entries = controllers.filter((entry) => Boolean(entry.room));
  current.unassigned = controllers.length - entries.length;
  current.unsupported = trvCandidates.length - warmers.length;
  current.unsupportedAc = all.filter(isAirConditionerWithoutControl).length;
  entries.sort((a, b) => labelFor(a).localeCompare(labelFor(b)));

  return entries.map((device) => {
    const kind = isAirConditionerCandidate(device) ? "ac" : "trv";
    const inRoom = (entry) => device.room && entry.room === device.room;
    const sensorIds = all.filter(
      (entry) => inRoom(entry) && isRoomSensor(entry),
    ).map((entry) => entry.id);
    const windowIds = all.filter(
      (entry) => inRoom(entry) && isContact(entry),
    ).map((entry) => entry.id);

    const previous = current.groups.find((group) => group.id === device.id);
    return {
      id: device.id,
      kind,
      powerKey: kind === "ac" ? powerKeyFor(device) : POWER_KEY,
      room: device.room,
      sensorIds,
      windowIds,
      note: sensorIds.length ? "" : "no room sensor in this room",
      overrideUntil: previous ? previous.overrideUntil : 0,
      lastIssued: previous ? previous.lastIssued : null,
      lastIssuedAt: previous ? previous.lastIssuedAt : 0,
      lastWriteAt: previous ? previous.lastWriteAt : 0,
      modeKey: previous ? previous.modeKey : "",
      powerOverrideUntil: previous ? previous.powerOverrideUntil : 0,
      lastIssuedPower: previous ? previous.lastIssuedPower : null,
      acForcedOff: previous ? Boolean(previous.acForcedOff) : false,
      acRestore: previous ? previous.acRestore : null,
      windowOpen: previous && previous.info ? previous.info.windowOpen : false,
      windowOpenSince: previous ? previous.windowOpenSince || 0 : 0,
      demand: previous ? previous.demand : null,
      info: null,
    };
  });
}

// ── Algorithm ────────────────────────────────────────────────────────────────

function weatherInfo(current) {
  const weather = current.mirror.get(WEATHER_ID);
  const forecast = current.mirror.get(FORECAST_ID);
  return {
    outdoor: weather ? temperature(weather.values.temperature) : null,
    forecastHigh: forecast ? temperature(forecast.values.temperature_max) : null,
    forecastLow: forecast ? temperature(forecast.values.temperature_min) : null,
  };
}

// The comfort target is the configured one, adjusted by the hub's weather:
// a mild outside drops heating, a hot forecast pre-cools (and holds the
// normal cooling target otherwise), a milder forecast lifts cooling by 1 °C.
function baseTargetFor(current, cooling, weather, awayEco) {
  const cfg = current.cfg;
  if (awayEco) {
    return { target: cooling ? cfg.awayCoolingTarget : cfg.awayTarget, reason: "" };
  }
  if (cooling) {
    const comfortCool = cfg.coolingTarget !== null ? cfg.coolingTarget : cfg.target;
    const high = weather.forecastHigh;
    if (high !== null && high >= cfg.hotForecast) {
      if (inPrecoolWindow(Number(current.now()), cfg)) {
        return { target: cfg.precoolTarget, reason: `pre-cooling before a ${formatTemp(high)}°C peak` };
      }
      return { target: comfortCool, reason: `hot day ahead (max ${formatTemp(high)}°C)` };
    }
    if (high !== null) {
      return { target: comfortCool + 1, reason: `mild forecast (max ${formatTemp(high)}°C)` };
    }
    return { target: comfortCool, reason: "" };
  }
  const comfortHeat = cfg.target;
  if (weather.outdoor !== null && weather.outdoor >= cfg.mildOutside && cfg.mildDrop > 0) {
    return {
      target: comfortHeat - cfg.mildDrop,
      reason: `mild outside (${formatTemp(weather.outdoor)}°C)`,
    };
  }
  if (weather.outdoor !== null) {
    return {
      target: comfortHeat,
      reason: `heating target (${formatTemp(weather.outdoor)}°C outside)`,
    };
  }
  return { target: comfortHeat, reason: "" };
}

// The room sensor is the source of truth. While the room is still below the
// target the unit's setpoint stays a lead above the unit's own reading so its
// valve keeps calling for heat; once the room is satisfied the setpoint goes
// below that reading so the valve closes. The room sensor, not the unit's
// sometimes-cold window or radiator sensor, decides which side the room is on.
// A cooling AC is mirrored: while the room is too warm its setpoint stays a
// lead below its reading, and rises above it once the room is satisfied.
// Both distances are the configured Valve lead and Valve close drop, so a home
// that overshoots can hold the unit nearer the room target.

function snapToStep(value, step, roundUp) {
  const steps = value / step;
  const eps = 1e-9;
  const rounded = roundUp ? Math.ceil(steps - eps) : Math.floor(steps + eps);
  return Math.round(rounded * step * 100) / 100;
}

// While calling, rounding goes in the direction that keeps the lead (up for
// heating, down for cooling) so a step cannot round the setpoint back below
// the unit's reading; when satisfied it rounds the other way so the unit can
// stop.
function compute(current, device, deviceTemp, roomTemp, baseTarget = current.cfg.target,
  minDefault = 5, maxDefault = 35, cooling = false, calling = false) {
  const cfg = current.cfg;
  const values = (device && device.values) || {};
  const low = temperature(values.min_target_temp);
  const high = temperature(values.max_target_temp);
  let wanted;
  if (deviceTemp == null) {
    wanted = baseTarget;
  } else if (calling) {
    if (cooling) {
      wanted = Math.min(baseTarget, deviceTemp - Math.max(roomTemp - baseTarget, cfg.valveLead));
    } else {
      wanted = Math.max(baseTarget, deviceTemp + Math.max(baseTarget - roomTemp, cfg.valveLead));
    }
  } else {
    wanted = cooling ? deviceTemp + cfg.valveDrop : deviceTemp - cfg.valveDrop;
  }
  const roundUp = cooling ? !calling : calling;
  const snapped = snapToStep(wanted, cfg.step, roundUp);
  let lowBound = Math.max(minDefault, low === null ? minDefault : low);
  let highBound = Math.min(maxDefault, high === null ? maxDefault : high);
  if (calling) {
    // While calling, the correction may not take the setpoint more than the
    // configured limit away from the room target.
    lowBound = Math.max(lowBound, baseTarget - cfg.maxCorrection);
    highBound = Math.min(highBound, baseTarget - cfg.minCorrection);
  }
  const gridLow = snapToStep(lowBound, cfg.step, true);
  const gridHigh = snapToStep(highBound, cfg.step, false);
  let target;
  if (gridLow <= gridHigh) {
    target = clamp(snapped, gridLow, gridHigh);
  } else {
    target = clamp(snapped, lowBound, highBound);
  }
  target = Math.round(target * 100) / 100;
  // Report the correction actually applied after step rounding; an idle
  // setpoint just below the unit's reading is not a correction.
  const correction = calling ? Math.round((baseTarget - target) * 100) / 100 : 0;
  return { correction, target };
}

function formatTemp(value) {
  return Number.isFinite(value) ? String(Math.round(value * 10) / 10) : "—";
}

function summaryFor(current) {
  const summary = {
    rooms: [],
    details: [],
    roomRows: [],
    temperatures: [],
    setpoints: [],
    corrections: [],
    openWindows: [],
    waiting: 0,
    overridden: 0,
    coolingGroups: 0,
    heatingGroups: 0,
    away: false,
    awayEco: false,
    awayPending: false,
    prewarm: false,
    plannedTarget: null,
    planReason: "",
    plannedTargets: [],
  };
  const now = Number(current.now());
  const rawZero = peopleHomeCount(current) === 0;
  if (!rawZero) {
    clearZeroSession(current);
  } else if (!current.peopleZeroSince || now < current.peopleZeroSince) {
    current.peopleZeroSince = now;
    current.awayPromptedFor = 0;
    current.awayConfirmedFor = 0;
    writeSaved(current);
  }
  const confirmedAway = rawZero && current.awayConfirmedFor === current.peopleZeroSince;
  const autoElapsed = rawZero && current.peopleZeroSince > 0 &&
    now - current.peopleZeroSince >= effectiveAwayAutoMs(current);
  const peopleAway = rawZero && (confirmedAway || autoElapsed);
  const awayPending = rawZero && !peopleAway;
  const prewarm = peopleAway && current.prewarmUntil > now;
  if (current.prewarmUntil && !prewarm) {
    current.prewarmUntil = 0;
    writeSaved(current);
  }
  const away = peopleAway && !prewarm;
  const awayEco = away && current.enabled && current.cfg.awayMode === "eco";
  const enabled = current.enabled && !(away && !awayEco);
  const weather = weatherInfo(current);
  summary.away = away;
  summary.awayEco = awayEco;
  summary.awayPending = awayPending;
  summary.prewarm = prewarm;
  summary.weather = weather;
  let firstReason = "";

  for (const group of current.groups) {
    const device = current.mirror.get(group.id);
    const isAc = group.kind === "ac";
    const ac = isAc && device ? acInfo(device, group.powerKey) : null;
    const sensorTemps = group.sensorIds.map((id) => {
      const sensor = current.mirror.get(id);
      return sensor ? temperature(sensor.values.temperature) : null;
    });
    const roomTemp = average(sensorTemps);
    const deviceTemp = device ? temperature(device.values.temperature) : null;
    const available = Boolean(device) && roomTemp !== null;
    const contactOpen = group.windowIds.some((id) => {
      const contact = current.mirror.get(id);
      return Boolean(contact && contact.values.contact === true);
    });
    if (contactOpen) {
      if (!group.windowOpenSince || now < group.windowOpenSince) group.windowOpenSince = now;
    } else {
      group.windowOpenSince = 0;
    }
    const openForMs = contactOpen ? now - group.windowOpenSince : 0;
    const windowOpen = contactOpen && openForMs >= current.cfg.windowOpenDelayMs;
    const overridden = group.overrideUntil > now;
    const powerOverride = group.powerOverrideUntil > now;
    const cooling = Boolean(isAc && ac &&
      (ac.cooling || (group.acForcedOff && group.acRestore && group.acRestore.mode === 2)));
    if (isAc && cooling) summary.coolingGroups++;
    else summary.heatingGroups++;
    const base = baseTargetFor(current, cooling, weather, awayEco);
    const baseTarget = base.target;
    let minDefault = isAc ? AC_MIN_TEMP : 5;
    let maxDefault = isAc ? AC_MAX_TEMP : 35;
    // Away eco only saves energy: a TRV is never asked above the Away heating
    // target and a cooling AC is never asked below the Away cooling target.
    if (awayEco) {
      if (cooling) minDefault = baseTarget;
      else maxDefault = baseTarget;
    }
    // Hysteresis on the room sensor: the room must cross a small band around
    // the target before the demand flips, so a 0.1 °C reading jiggle does not
    // toggle the unit's valve.
    const halfBand = current.cfg.deadband / 2;
    let demand = group.demand;
    if (roomTemp !== null) {
      if (cooling) {
        if (roomTemp > baseTarget + halfBand) demand = true;
        else if (roomTemp <= baseTarget - halfBand) demand = false;
      } else {
        if (roomTemp < baseTarget - halfBand) demand = true;
        else if (roomTemp >= baseTarget + halfBand) demand = false;
      }
      if (demand == null) demand = cooling ? roomTemp > baseTarget : roomTemp < baseTarget;
    }
    const calling = Boolean(demand);
    if (group.demand !== demand) {
      group.demand = demand;
      group.lastWriteAt = 0;
    }
    const computed = available
      ? compute(current, device, deviceTemp, roomTemp, baseTarget, minDefault, maxDefault,
        cooling, calling)
      : null;
    if (enabled && !awayEco) {
      summary.plannedTargets.push(baseTarget);
      if (!firstReason && base.reason) firstReason = base.reason;
    }
    const word = isAc && ac && ac.cooling ? "cooling" : "heating";
    const wasOpen = group.windowOpen;
    if (windowOpen !== wasOpen) {
      log("info", `${group.room}: ${windowOpen
        ? `window open — ${word} off`
        : `window closed — ${word} back on at ${formatTemp(computed ? computed.target : baseTarget)}°C`}`);
      notify(current, windowOpen
        ? `${group.room}: window open — ${word} off`
        : `${group.room}: window closed — ${word} back on`);
    }
    group.windowOpen = windowOpen;

    let powerNow = null;
    let isOffNow = false;
    if (isAc && device && ac) {
      const forcedOff = windowOpen || !enabled;
      const currentOn = ac.isOn;
      if (forcedOff) {
        if (currentOn === true) {
          if (!group.acForcedOff) {
            group.acRestore = {
              wasOn: true,
              mode: group.powerKey === "heating_mode" ? (ac.modeNum || 3) : null,
            };
          }
          const offValue = group.powerKey === "on" ? false : 0;
          current.api.setDeviceValue(group.id, group.powerKey, offValue);
          device.values[group.powerKey] = offValue;
          group.lastIssuedPower = offValue;
          group.acForcedOff = true;
        } else if (currentOn === false && !group.acForcedOff) {
          group.acForcedOff = true;
          group.acRestore = { wasOn: false, mode: null };
        }
      } else if (group.acForcedOff) {
        const wasOn = Boolean(group.acRestore && group.acRestore.wasOn);
        if (!powerOverride) {
          if (wasOn && currentOn !== true) {
            const onValue = group.powerKey === "on"
              ? true
              : group.powerKey === "heating_mode" ? (group.acRestore.mode || 3) : 1;
            current.api.setDeviceValue(group.id, group.powerKey, onValue);
            device.values[group.powerKey] = onValue;
            group.lastIssuedPower = onValue;
          }
          group.acForcedOff = false;
          group.acRestore = null;
        }
      }
      const onAfter = powerIsOn(group.powerKey, device.values[group.powerKey]);
      isOffNow = onAfter === false;
      powerNow = onAfter === null ? null : onAfter ? 1 : 0;
    } else {
      // A hand change wins over corrections, but not over the safety off: an
      // open window, Away or the master switch always cuts power to the valve.
      const havePower = device ? temperature(device.values[POWER_KEY]) : null;
      const wantPower = device ? (windowOpen || !enabled ? 0 : 1) : null;
      if (wantPower !== null && havePower !== wantPower && (wantPower === 0 || !powerOverride)) {
        current.api.setDeviceValue(group.id, POWER_KEY, wantPower);
        device.values[POWER_KEY] = wantPower;
        group.lastIssuedPower = wantPower;
      }
      powerNow = device ? temperature(device.values[POWER_KEY]) : null;
      isOffNow = powerNow === 0;
    }

    const skipSetpoint = Boolean(isAc && ac && ac.skipSetpoint);
    const powerBlocked = isAc ? isOffNow : powerNow === 0;
    const canCorrect = enabled && !windowOpen && available && !overridden &&
      !powerOverride && !powerBlocked && !skipSetpoint;
    const paused = !enabled || windowOpen || powerBlocked || powerOverride || skipSetpoint;
    const modeKey = `${awayEco ? "eco" : away ? "away" : "home"}|${enabled ? "on" : "off"}|${prewarm ? "prewarm" : "none"}|${windowOpen ? "open" : "closed"}`;
    if (group.modeKey !== modeKey) {
      group.modeKey = modeKey;
      group.lastWriteAt = 0;
    }
    if (device && canCorrect) {
      const wanted = computed.target;
      const have = temperature(device.values[TARGET_KEY]);
      const inEffect = group.lastIssued !== null &&
        Math.abs(group.lastIssued - wanted) <= current.cfg.echoTolerance;
      // After a target has been set, small differences around the unit's
      // current setpoint are held: re-sending a 0.5 °C flip only wakes the
      // battery valve for no comfort gain.
      const tolerance = Math.max(
        current.cfg.echoTolerance,
        group.lastIssued !== null ? current.cfg.deadband : 0,
      );
      const closeEnough = have !== null && Math.abs(have - wanted) <= tolerance;
      // A minimum interval between setpoint writes keeps the valve from being
      // woken by every correction, except for a large move that matters.
      const dwellActive = current.cfg.minWriteIntervalMs > 0 && group.lastWriteAt > 0 &&
        now >= group.lastWriteAt && now - group.lastWriteAt < current.cfg.minWriteIntervalMs;
      const bigChange = have !== null && Math.abs(have - wanted) >= 2;
      if (!inEffect && !closeEnough && (!dwellActive || bigChange)) {
        current.api.setDeviceValue(group.id, TARGET_KEY, wanted);
        group.lastIssued = wanted;
        group.lastIssuedAt = now;
        group.lastWriteAt = now;
        device.values[TARGET_KEY] = wanted; // optimistic; the echo confirms it
      }
    }

    group.info = {
      windowOpen,
      paused,
      roomTemp,
      trvTemp: deviceTemp,
      result: computed,
      canCorrect,
      isAc,
      cooling,
    };
    summary.rooms.push(group.room);
    if (available) {
      summary.temperatures.push(roomTemp);
      if (canCorrect) {
        summary.setpoints.push(computed.target);
        summary.corrections.push(computed.correction);
      }
    }
    if (windowOpen) summary.openWindows.push(group.room);
    if (!available) summary.waiting++;
    if (overridden) summary.overridden++;

    const deviceName = device && device.name ? device.name : group.id;
    const effectiveSet = temperature(device && device.values[TARGET_KEY]);
    const roomState = !available ? "Wait"
      : windowOpen || !enabled ? "Off"
      : powerOverride ? "Manual"
      : isOffNow ? "Off"
      : overridden ? "Manual"
      : skipSetpoint ? "Paused"
      : awayEco ? "Eco"
      : calling ? (cooling ? "Cool" : "Heat") : "Idle";
    let detail = `${group.room} · ${deviceName}: room ${formatTemp(roomTemp)}°C`;
    let reason = "";
    if (!available) reason = `waiting (${group.note || "no temperature reading"})`;
    else if (windowOpen) {
      const freeCooling = cooling && weather.outdoor !== null && roomTemp !== null &&
        weather.outdoor < roomTemp;
      reason = `window open, ${word} off${freeCooling ? " (free cooling)" : ""}`;
    } else if (contactOpen) {
      const minutesLeft = Math.max(
        1,
        Math.ceil((current.cfg.windowOpenDelayMs - openForMs) / 60000),
      );
      reason = `window open — waiting ${minutesLeft} min before ${word} off`;
    } else if (!current.enabled) reason = "paused from the app";
    else if (away && !awayEco) reason = "away, nobody home";
    else if (powerOverride) reason = "power changed by hand, left alone";
    else if (overridden) reason = "setpoint changed by hand, left alone";
    else if (skipSetpoint) {
      reason = `${ac && ac.modeLabel ? ac.modeLabel + ", " : ""}setpoint not adjusted`;
    }
    if (reason) {
      detail += ` — ${reason}`;
    } else {
      const readingWord = isAc ? "unit" : "valve";
      const shownSet = effectiveSet === null ? computed.target : effectiveSet;
      detail += `, ${readingWord} reads ${formatTemp(deviceTemp)}°C → set to ${formatTemp(shownSet)}°C`;
      if (calling && Math.abs(computed.correction) > 0.01) {
        detail += ` (sensor offset ${formatTemp(computed.correction)}°C from the room target)`;
      }
      reason = [base.reason, prewarm && "pre-warming for home", awayEco && "eco, nobody home",
        summary.awayPending && "awaiting confirmation", !calling && "room at target"]
        .filter(Boolean)
        .join(" — ");
      if (reason) detail += ` — ${reason}`;
    }
    summary.details.push(detail);
    summary.roomRows.push({
      room: group.room,
      now: formatTemp(roomTemp),
      set: isOffNow ? "Off" : !available ? "—"
        : formatTemp(effectiveSet === null ? (computed ? computed.target : null) : effectiveSet),
      state: roomState,
      valve: deviceName,
      reading: formatTemp(deviceTemp),
      offset: computed && calling ? formatTemp(computed.correction) : "—",
      detail,
      reason: reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : "",
    });
  }

  if (current.unassigned > 0) {
    summary.details.push(
      `${current.unassigned} thermostat${current.unassigned === 1 ? "" : "s"} without a room — assign rooms in the app`,
    );
  }
  if (current.unsupportedAc > 0) {
    summary.details.push(
      `${current.unsupportedAc} air conditioner${current.unsupportedAc === 1 ? "" : "s"} without a power control — left alone`,
    );
  }
  if (summary.plannedTargets.length) {
    const first = summary.plannedTargets[0];
    if (summary.plannedTargets.every((value) => Math.abs(value - first) <= 0.01)) {
      summary.plannedTarget = first;
      summary.planReason = firstReason;
    }
  }
  summary.allPaused = current.groups.length > 0 &&
    current.groups.every((group) => group.info.paused);
  return summary;
}

function actionWord(summary) {
  if (summary.coolingGroups > 0 && summary.heatingGroups > 0) return "climate";
  if (summary.coolingGroups > 0) return "cooling";
  return "heating";
}

function offNoun(current) {
  return current.groups.some((group) => group.kind === "ac") ? "climate" : "valves";
}

function summaryTarget(current, summary) {
  if (summary.away && summary.awayEco) {
    if (summary.coolingGroups > 0 && summary.heatingGroups === 0) {
      return current.cfg.awayCoolingTarget;
    }
    return current.cfg.awayTarget;
  }
  if (summary.coolingGroups > 0 && summary.heatingGroups === 0 &&
      current.cfg.coolingTarget !== null) {
    return current.cfg.coolingTarget;
  }
  return current.cfg.target;
}

function plannedTargetFor(current, summary) {
  return summary.plannedTarget !== null ? summary.plannedTarget : summaryTarget(current, summary);
}

function subtitleFor(current, summary) {
  if (!current.enabled) {
    return `Paused — ${offNoun(current)} off, ${formatTemp(current.cfg.target)}°C target kept`;
  }
  if (!current.groups.length) {
    if (current.unsupported > 0) {
      return `No controllable thermostats — ${current.unsupported} TRV${current.unsupported === 1 ? " lacks" : "s lack"} a heating switch`;
    }
    if (current.unsupportedAc > 0) {
      return `No controllable thermostats — ${current.unsupportedAc} air conditioner${current.unsupportedAc === 1 ? " lacks" : "s lack"} a power control`;
    }
    return current.unassigned > 0
      ? `No rooms ready — ${current.unassigned} thermostat${current.unassigned === 1 ? "" : "s"} without a room`
      : "No thermostats found — give your TRVs a room";
  }
  if (summary.away && current.enabled) {
    if (summary.awayEco) {
      return `Eco — nobody home, holding ${formatTemp(summaryTarget(current, summary))}°C`;
    }
    return `Away — nobody home, ${offNoun(current)} off, ${formatTemp(current.cfg.target)}°C target kept`;
  }
  if (summary.waiting === current.groups.length) return "Waiting for room sensors";
  if (summary.prewarm) {
    const openNote = summary.openWindows.length
      ? ` — ${summary.openWindows.length} window open`
      : "";
    return `Pre-warming — nobody home, holding ${formatTemp(plannedTargetFor(current, summary))}°C${openNote}`;
  }

  const controlled = current.groups.length - summary.waiting;
  const target = formatTemp(plannedTargetFor(current, summary));
  const scope = summary.waiting
    ? `Correcting ${controlled} of ${current.groups.length} rooms to ${target}°C`
    : `Correcting ${current.groups.length} room${current.groups.length === 1 ? "" : "s"} to ${target}°C`;
  const unassignedNote = current.unassigned > 0
    ? ` — ${current.unassigned} thermostat${current.unassigned === 1 ? "" : "s"} without a room`
    : "";
  const pendingNote = summary.awayPending ? " — nobody home, Away awaiting confirmation" : "";
  const word = actionWord(summary);
  if (summary.openWindows.length) {
    return `${scope} — ${summary.openWindows.length} window open, ${word} off${unassignedNote}${pendingNote}`;
  }
  if (summary.overridden) return `${scope} — ${summary.overridden} target set by hand${unassignedNote}${pendingNote}`;
  const reasonNote = summary.planReason ? ` — ${summary.planReason}` : "";
  return `${scope}${reasonNote}${unassignedNote}${pendingNote}`;
}

function statusText(current, summary) {
  const target = formatTemp(plannedTargetFor(current, summary));
  const action = actionWord(summary);
  const word = action.charAt(0).toUpperCase() + action.slice(1);
  if (!current.enabled) {
    return `Away — ${offNoun(current)} off, ${formatTemp(current.cfg.target)}°C target kept`;
  }
  if (!current.groups.length) return "Waiting for thermostats";
  if (summary.away && current.enabled) {
    if (summary.awayEco) {
      return `Eco — nobody home, holding ${formatTemp(summaryTarget(current, summary))}°C`;
    }
    return `Away — nobody home, ${offNoun(current)} off, ${formatTemp(current.cfg.target)}°C target kept`;
  }
  if (summary.waiting === current.groups.length) return "Waiting for room sensors";
  if (summary.prewarm) {
    return `Pre-warming — nobody home, holding ${target}°C`;
  }
  const pendingNote = summary.awayPending ? " — nobody home, Away awaiting confirmation" : "";
  if (summary.openWindows.length) {
    return `${word} off — ${summary.openWindows.length} window open${pendingNote}`;
  }
  if (summary.allPaused) return `${word} off — changed by hand${pendingNote}`;
  const reasonNote = summary.planReason ? ` — ${summary.planReason}` : "";
  return `${word} to ${target}°C${reasonNote}${pendingNote}`;
}

function maybePromptAway(current, summary) {
  if (!current.cfg.notify) return;
  if (!summary.awayPending) return;
  const zeroSince = current.peopleZeroSince;
  if (!zeroSince) return;
  const now = Number(current.now());
  if (now - zeroSince < current.cfg.awayPromptMs) return;
  if (current.awayPromptedFor === zeroSince) return;

  current.awayPromptedFor = zeroSince;
  writeSaved(current);
  const minutes = Math.round(current.cfg.awayPromptMs / 60000);
  const body = minutes > 0
    ? `Nobody home for ${minutes} min — switch to Away mode?`
    : "Nobody home — switch to Away mode?";
  const remainingMs = Math.max(0, current.cfg.awayAutoMs - (now - zeroSince));
  const ttlSeconds = Math.min(24 * 3600, Math.max(60, Math.ceil((remainingMs + 3600000) / 1000)));
  notify(current, body, {
    actions: [{
      title: "Switch to Away",
      action: "adaptive.away.confirm",
      ttlSeconds,
    }],
  });
  log("info", `Asked to confirm Away — ${body}`);
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Adaptive Thermostat",
    type: "thermostat",
    capabilities: ["on"],
    state: statePatch,
    metadata: { virtual: true, kind: "intelligence", icon: "thermostat", subtitle, ui: STATUS_UI },
  };
}

function publish(current) {
  if (!current || current.stopped) return null;
  const summary = summaryFor(current);
  maybePromptAway(current, summary);
  const weather = summary.weather;
  const details = summary.details.slice();
  if (weather.outdoor !== null || weather.forecastHigh !== null) {
    const bits = [];
    if (weather.outdoor !== null) bits.push(`${formatTemp(weather.outdoor)}°C now`);
    if (weather.forecastHigh !== null) bits.push(`high ${formatTemp(weather.forecastHigh)}°C`);
    if (weather.forecastLow !== null) bits.push(`low ${formatTemp(weather.forecastLow)}°C`);
    details.unshift(`Weather: ${bits.join(", ")}.`);
  }
  const patch = {
    on: current.enabled,
    status_text: statusText(current, summary),
    state: !current.groups.length || summary.waiting === current.groups.length
      ? "waiting"
      : summary.allPaused ? "paused" : actionWord(summary),
    target_temp: summaryTarget(current, summary),
    rooms: summary.rooms.join(", ") || "—",
    details: details.join("\n") || "No rooms detected yet",
    room_rows: summary.roomRows,
    unassigned: current.unassigned,
    away_pending: summary.awayPending === true,
  };
  const roomTemp = average(summary.temperatures);
  const setpoint = average(summary.setpoints);
  const correction = average(summary.corrections);
  patch.temperature = roomTemp === null ? "" : roomTemp;
  patch.valve_setpoint = setpoint === null ? "" : setpoint;
  patch.correction = correction === null ? "" : correction;
  patch.outdoor_temp = weather.outdoor === null ? "" : Math.round(weather.outdoor * 10) / 10;
  patch.forecast_high = weather.forecastHigh === null ? "" : Math.round(weather.forecastHigh * 10) / 10;

  current.api.updateDeviceState(STATUS_ID, patch);

  const subtitle = subtitleFor(current, summary);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    // metadata.subtitle is metadata, not state: upsert only when it changes.
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
  return summary;
}

// Confirm Away from the notification action button. Ignored when somebody is
// back (a stale notification tapped after returning) — confirming never
// overrides the home state.
function confirmAway(current) {
  if (!current) return { ok: false, message: "Plugin is not running." };
  if (peopleHomeCount(current) !== 0) {
    return { ok: false, message: "Someone is home — Away stays off." };
  }
  if (!current.peopleZeroSince) {
    current.peopleZeroSince = Number(current.now());
    current.awayPromptedFor = current.peopleZeroSince;
    writeSaved(current);
  }
  if (current.awayConfirmedFor === current.peopleZeroSince) {
    return { ok: true, message: "Away is already active." };
  }
  current.awayConfirmedFor = current.peopleZeroSince;
  writeSaved(current);
  publish(current);
  log("info", "Away confirmed from the notification");
  return { ok: true, message: "Away started." };
}

// Manual "coming home" trigger: hold the normal comfort target instead of Away
// until someone is home or the pre-warm window (prewarm_minutes) expires.
function prewarmNow(current) {
  if (!current) return { ok: false, message: "Plugin is not running." };
  if (!current.enabled) {
    return { ok: false, message: "Adaptive Thermostat is paused — switch it on first." };
  }
  if (!awayIsActive(current)) {
    return { ok: false, message: "Away isn't active — the comfort target is already held." };
  }
  const minutes = Math.round(current.cfg.prewarmMs / 60000);
  current.prewarmUntil = Number(current.now()) + current.cfg.prewarmMs;
  writeSaved(current);
  const target = formatTemp(plannedTargetFor(current, publish(current)));
  log("info", `pre-warming for up to ${minutes} min from the app — holding ${target}°C`);
  return { ok: true, message: `Pre-warming — holding ${target}°C for up to ${minutes} min.` };
}

// ── Event handling ───────────────────────────────────────────────────────────

function handleEvent(current, event) {
  if (!current || current.stopped || !event || !event.deviceId) return;
  const id = String(event.deviceId);
  const before = current.mirror.get(id);
  const tracked = current.groups.some((group) => group.id === id ||
    group.sensorIds.includes(id) || group.windowIds.includes(id)) ||
    Boolean(before && before.capabilities.includes("people_home")) ||
    id === WEATHER_ID || id === FORECAST_ID;
  if (!tracked) return;
  const group = current.groups.find((entry) => entry.id === id);
  const powerKey = group ? group.powerKey : POWER_KEY;
  const previous = before && before.values[TARGET_KEY];
  const previousPower = before && before.values[powerKey];
  noteMirror(current, event);

  const now = Number(current.now());
  if (group && event.state && TARGET_KEY in event.state) {
    const incoming = temperature(event.state[TARGET_KEY]);
    const prior = temperature(previous);
    const issued = group.lastIssued;
    const echo = issued !== null && incoming !== null &&
      Math.abs(incoming - issued) <= current.cfg.echoTolerance;
    const recentWrite = group.lastIssuedAt > 0 && now >= group.lastIssuedAt &&
      now - group.lastIssuedAt < 1500;
    if (incoming != null && prior != null && incoming !== prior && !echo && !recentWrite) {
      group.overrideUntil = now + current.cfg.overrideMs;
      group.lastIssued = null;
      log("info", `${group.room}: ${group.kind === "ac" ? "unit" : "TRV"} target changed to ${incoming}°C by hand — leaving it alone`);
    }
  }
  if (group && event.state && powerKey in event.state) {
    const incomingPower = powerIsOn(powerKey, event.state[powerKey]);
    const priorPower = powerIsOn(powerKey, previousPower);
    const issuedPower = powerIsOn(powerKey, group.lastIssuedPower);
    // lastIssuedPower is in-memory and empty after a restart. Compare against
    // the mirrored value too, so the first power report after a restart is not
    // mistaken for someone turning the unit by hand.
    if (incomingPower !== null && priorPower !== null && incomingPower !== priorPower &&
        incomingPower !== issuedPower) {
      group.powerOverrideUntil = now + current.cfg.overrideMs;
      group.lastIssuedPower = null;
      const what = group.kind === "ac" ? "air conditioner" : "heating";
      log("info", `${group.room}: ${what} switched ${incomingPower ? "on" : "off"} by hand — leaving it alone`);
    }
  }
  publish(current);
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  stop();
  const cfg = readConfig(config || (api.getConfig && api.getConfig()));
  const saved = readSaved();
  state = {
    api,
    cfg,
    mirror: new Map(),
    groups: [],
    loaded: false,
    unassigned: 0,
    unsupported: 0,
    unsupportedAc: 0,
    enabled: saved.enabled,
    prewarmUntil: saved.prewarmUntil,
    peopleZeroSince: saved.peopleZeroSince,
    awayPromptedFor: saved.awayPromptedFor,
    awayConfirmedFor: saved.awayConfirmedFor,
    subtitle: "Waiting for the hub's device list",
    timer: null,
    disposers: [],
    stopped: false,
    now: () => Date.now(), // test seam
  };

  api.registerDevice(statusDevice({
    on: state.enabled,
    status_text: "Waiting for thermostats",
    state: "paused",
    target_temp: cfg.target,
    rooms: "—",
    valve_setpoint: "",
    details: "No rooms detected yet",
    room_rows: [],
    unassigned: 0,
    outdoor_temp: "",
    forecast_high: "",
  }, state.subtitle));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      if (!current.enabled) current.prewarmUntil = 0;
      writeSaved(current);
      publish(current);
      log("info", current.enabled ? "Enabled from the app" : "Paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction(async (action) => {
      const current = state;
      if (action === "adaptive.prewarm") return prewarmNow(current);
      if (action === "adaptive.away.confirm") return confirmAway(current);
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) return { ok: false, message: "Adaptive Thermostat is paused — switch it on first." };

      const ready = current.groups.filter((group) => group.info && group.info.canCorrect);
      if (!ready.length) {
        if (!current.loaded) {
          return { ok: false, message: "Still waiting for the hub's device list — try again in a moment." };
        }
        const first = current.groups[0];
        const message = !first
          ? current.unassigned > 0
            ? `${current.unassigned} thermostat${current.unassigned === 1 ? "" : "s"} without a room — assign rooms in the app.`
            : current.unsupportedAc > 0
              ? `${current.unsupportedAc} air conditioner${current.unsupportedAc === 1 ? "" : "s"} without a power control.`
              : "No thermostats with a target temperature found."
          : first.info && first.info.windowOpen
            ? `Window open — ${first.info.cooling ? "cooling" : "heating"} is off in every room.`
            : first.note || "Waiting for temperature readings.";
        return { ok: false, message };
      }
      const info = ready[0].info;
      const prefix = ready.length > 1 ? `${ready.length} rooms ready. ` : "";
      const label = info.isAc ? "unit" : "TRV";
      return {
        ok: true,
        message: `${prefix}Room ${formatTemp(info.roomTemp)}°C, ${label} ${formatTemp(info.trvTemp)}°C — correction ${formatTemp(info.result.correction)}°C, ${label} target ${formatTemp(info.result.target)}°C.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      current.loaded = true;
      current.groups = buildGroups(current);
      log("info", `Using ${current.groups.length} room(s) from hub device assignments`);
      publish(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => handleEvent(state, event)),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => publish(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

// Test seams, prefixed as the plugin guide allows. Never used by the hub.
function __tick() {
  publish(state);
}
function __setNow(fn) {
  if (state) state.now = fn || (() => Date.now());
}
function __status() {
  if (!state) return null;
  return {
    timerActive: Boolean(state.timer),
    disposerCount: state.disposers.length,
    groups: state.groups.length,
    rooms: state.groups.map((group) => group.room),
  };
}

module.exports = { start, setConfig, stop, __tick, __setNow, __status };
