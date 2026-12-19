"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-adaptive-thermostat — a small local processor for the TRVs you already
// have. It finds each warmer's room from the hub's device graph, corrects the
// setpoint from that room's sensors and pauses on open contacts. Clean-room
// reimplementation of the idea, not of any upstream source. No hardware, no
// cloud, no polling.

const STATUS_ID = "doimus-adaptive-thermostat";
const TARGET_KEY = "target_temp";
const POWER_KEY = "heating_state";

// Only `on` is writable: everything else on the status card is a readout.
// metadata.ui rows of type "value" are read-only and need no capability.
const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "target_temp", label: "Room target", format: "celsius" },
        { type: "value", key: "temperature", label: "Average room", format: "celsius" },
        { type: "table", key: "room_rows", label: "Room by room" },
      ],
    },
  ],
};

let state = null;

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Adaptive Thermostat] ${message}`);
  }
}

function stateFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, "doimus-adaptive-thermostat.json");
}

function readEnabled() {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    return typeof saved.enabled === "boolean" ? saved.enabled : true;
  } catch {
    return true;
  }
}

function writeEnabled(enabled) {
  const file = stateFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the master switch: ${error.message}`);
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

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const lo = num(cfg.min_correction_c, -3);
  const hi = num(cfg.max_correction_c, 3);
  const step = num(cfg.setpoint_step_c, 0.5);
  return {
    target: clamp(num(cfg.target_temperature_c, 21), 5, 35),
    minCorrection: Math.min(lo, hi),
    maxCorrection: Math.max(lo, hi),
    step: step > 0 ? step : 0.5,
    intervalMs: Math.max(10, num(cfg.interval_seconds, 60)) * 1000,
    overrideMs: Math.max(0, num(cfg.override_minutes, 30)) * 60000,
    echoTolerance: Math.max(0, num(cfg.echo_tolerance_c, 0.25)),
  };
}

// ── Mirror and room inference ────────────────────────────────────────────────

// Snapshot devices carry `id`, live events carry `deviceId`. Both are folded
// into one local map; the algorithm never asks the hub for a device.
function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id) return;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", room: "", capabilities: [], values: {}, virtual: false };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) {
    entry.virtual = Boolean(device.metadata.virtual);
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
  return !entry.virtual && [TARGET_KEY, "temperature", "min_target_temp"]
    .every((key) => entry.capabilities.includes(key));
}

function isWarmer(entry) {
  return isValveCandidate(entry) && entry.capabilities.includes(POWER_KEY);
}

function isRoomSensor(entry) {
  return !entry.virtual && !entry.capabilities.includes(TARGET_KEY) && reports(entry, "temperature");
}

function isContact(entry) {
  return !entry.virtual && reports(entry, "contact");
}

function labelFor(entry) {
  return [entry.room, entry.name || entry.id].filter(Boolean).join(" · ");
}

// One group per warmer. The room comes only from the hub's own device
// assignment; every temperature sensor and contact in that room joins the
// group. Device names are never used.
function buildGroups(current) {
  const all = [...current.mirror.values()];
  const candidates = all.filter(isValveCandidate);
  const warmers = candidates.filter(isWarmer);
  const entries = warmers.filter((entry) => Boolean(entry.room));
  current.unassigned = warmers.length - entries.length;
  current.unsupported = candidates.length - warmers.length;
  entries.sort((a, b) => labelFor(a).localeCompare(labelFor(b)));

  return entries.map((trv) => {
    const inRoom = (entry) => trv.room && entry.room === trv.room;
    const sensorIds = all.filter(
      (entry) => inRoom(entry) && isRoomSensor(entry),
    ).map((entry) => entry.id);
    const windowIds = all.filter(
      (entry) => inRoom(entry) && isContact(entry),
    ).map((entry) => entry.id);

    const previous = current.groups.find((group) => group.id === trv.id);
    return {
      id: trv.id,
      room: trv.room,
      sensorIds,
      windowIds,
      note: sensorIds.length ? "" : "no room sensor in this room",
      overrideUntil: previous ? previous.overrideUntil : 0,
      lastIssued: previous ? previous.lastIssued : null,
      lastIssuedAt: previous ? previous.lastIssuedAt : 0,
      powerOverrideUntil: previous ? previous.powerOverrideUntil : 0,
      lastIssuedPower: previous ? previous.lastIssuedPower : null,
      windowOpen: previous && previous.info ? previous.info.windowOpen : false,
      info: null,
    };
  });
}

// ── Algorithm ────────────────────────────────────────────────────────────────

// The room sensor is the source of truth. If it is warmer than the TRV thinks,
// the TRV's setpoint must come down by the same amount: the valve switches off
// earlier in its own frame of reference, but the room lands on the target.
function compute(current, trv, trvTemp, roomTemp) {
  const cfg = current.cfg;
  const correction = trvTemp == null
    ? 0
    : clamp(roomTemp - trvTemp, cfg.minCorrection, cfg.maxCorrection);
  const snapped = Math.round((cfg.target - correction) / cfg.step) * cfg.step;
  const values = (trv && trv.values) || {};
  const low = temperature(values.min_target_temp);
  const high = temperature(values.max_target_temp);
  const target = Math.round(clamp(
    snapped,
    Math.max(5, low === null ? 5 : low),
    Math.min(35, high === null ? 35 : high),
  ) * 100) / 100;
  // Report the correction actually applied after step rounding.
  return { correction: Math.round((cfg.target - target) * 100) / 100, target };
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
  };

  for (const group of current.groups) {
    const trv = current.mirror.get(group.id);
    const sensorTemps = group.sensorIds.map((id) => {
      const sensor = current.mirror.get(id);
      return sensor ? temperature(sensor.values.temperature) : null;
    });
    const roomTemp = average(sensorTemps);
    const trvTemp = trv ? temperature(trv.values.temperature) : null;
    const available = Boolean(trv) && roomTemp !== null;
    const windowOpen = group.windowIds.some((id) => {
      const contact = current.mirror.get(id);
      return Boolean(contact && contact.values.contact === true);
    });
    const now = Number(current.now());
    const overridden = group.overrideUntil > now;
    const powerOverride = group.powerOverrideUntil > now;
    const computed = available ? compute(current, trv, trvTemp, roomTemp) : null;
    const wasOpen = group.windowOpen;
    if (windowOpen !== wasOpen) {
      log("info", `${group.room}: ${windowOpen
        ? "window open — heating off"
        : `window closed — heating back on at ${formatTemp(computed ? computed.target : current.cfg.target)}°C`}`);
    }

    // A hand change wins over corrections, but not over the safety off: an open
    // window or the master switch always cuts power to the valve.
    const havePower = trv ? temperature(trv.values[POWER_KEY]) : null;
    const wantPower = trv ? (windowOpen || !current.enabled ? 0 : 1) : null;
    if (wantPower !== null && havePower !== wantPower && !powerOverride) {
      current.api.setDeviceValue(group.id, POWER_KEY, wantPower);
      trv.values[POWER_KEY] = wantPower;
      group.lastIssuedPower = wantPower;
    }

    const powerNow = trv ? temperature(trv.values[POWER_KEY]) : null;
    const canCorrect = current.enabled && !windowOpen && available && !overridden &&
      !powerOverride && powerNow !== 0;
    const paused = !current.enabled || windowOpen || powerNow === 0 || powerOverride;
    if (trv && canCorrect) {
      const wanted = computed.target;
      const have = temperature(trv.values[TARGET_KEY]);
      const inEffect = group.lastIssued !== null &&
        Math.abs(group.lastIssued - wanted) <= current.cfg.echoTolerance;
      const closeEnough = have !== null &&
        Math.abs(have - wanted) <= current.cfg.echoTolerance;
      if (!inEffect && !closeEnough) {
        current.api.setDeviceValue(group.id, TARGET_KEY, wanted);
        group.lastIssued = wanted;
        group.lastIssuedAt = now;
        trv.values[TARGET_KEY] = wanted; // optimistic; the echo confirms it
      }
    }

    group.info = { windowOpen, paused, roomTemp, trvTemp, result: computed, canCorrect };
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

    const valveName = trv && trv.name ? trv.name : group.id;
    const effectiveSet = temperature(trv && trv.values[TARGET_KEY]);
    const roomState = !available ? "Wait"
      : powerOverride ? "Manual"
      : powerNow === 0 || windowOpen || !current.enabled ? "Off"
      : overridden ? "Manual" : "Heat";
    let detail = `${group.room} · ${valveName}: room ${formatTemp(roomTemp)}°C`;
    if (!available) detail += ` — waiting (${group.note || "no temperature reading"})`;
    else if (powerOverride) detail += " — power changed by hand, left alone";
    else if (overridden) detail += " — setpoint changed by hand, left alone";
    else if (windowOpen) detail += " — window open, heating off";
    else if (!current.enabled) detail += " — paused from the app";
    else {
      detail += `, valve reads ${formatTemp(trvTemp)}°C → set to ${formatTemp(computed.target)}°C`;
      if (Math.abs(computed.correction) > 0.01) {
        detail += ` (sensor offset ${formatTemp(computed.correction)}°C from the room target)`;
      }
    }
    summary.details.push(detail);
    summary.roomRows.push({
      room: group.room,
      now: formatTemp(roomTemp),
      set: powerNow === 0 ? "Off" : !available ? "—"
        : formatTemp(effectiveSet === null ? (computed ? computed.target : null) : effectiveSet),
      state: roomState,
      valve: valveName,
      reading: formatTemp(trvTemp),
      offset: computed ? formatTemp(computed.correction) : "—",
      detail,
    });
  }

  if (current.unassigned > 0) {
    summary.details.push(
      `${current.unassigned} thermostat${current.unassigned === 1 ? "" : "s"} without a room — assign rooms in the app`,
    );
  }
  summary.allPaused = current.groups.length > 0 &&
    current.groups.every((group) => group.info.paused);
  return summary;
}

function subtitleFor(current, summary) {
  if (!current.enabled) return `Paused — valves off, ${formatTemp(current.cfg.target)}°C target kept`;
  if (!current.groups.length) {
    if (current.unsupported > 0) {
      return `No controllable thermostats — ${current.unsupported} TRV${current.unsupported === 1 ? " lacks" : "s lack"} a heating switch`;
    }
    return current.unassigned > 0
      ? `No rooms ready — ${current.unassigned} thermostat${current.unassigned === 1 ? "" : "s"} without a room`
      : "No thermostats found — give your TRVs a room";
  }
  if (summary.waiting === current.groups.length) return "Waiting for room sensors";

  const controlled = current.groups.length - summary.waiting;
  const scope = summary.waiting
    ? `Correcting ${controlled} of ${current.groups.length} rooms to ${formatTemp(current.cfg.target)}°C`
    : `Correcting ${current.groups.length} room${current.groups.length === 1 ? "" : "s"} to ${formatTemp(current.cfg.target)}°C`;
  const unassignedNote = current.unassigned > 0
    ? ` — ${current.unassigned} thermostat${current.unassigned === 1 ? "" : "s"} without a room`
    : "";
  if (summary.openWindows.length) {
    return `${scope} — ${summary.openWindows.length} window open, heating off${unassignedNote}`;
  }
  if (summary.overridden) return `${scope} — ${summary.overridden} target set by hand${unassignedNote}`;
  return `${scope}${unassignedNote}`;
}

function statusText(current, summary) {
  const target = formatTemp(current.cfg.target);
  if (!current.enabled) return `Away — valves off, ${target}°C target kept`;
  if (!current.groups.length) return "Waiting for thermostats";
  if (summary.waiting === current.groups.length) return "Waiting for room sensors";
  if (summary.openWindows.length) {
    return `Heating off — ${summary.openWindows.length} window open`;
  }
  if (summary.allPaused) return "Heating off — changed by hand";
  return `Heating to ${target}°C`;
}

function publish(current) {
  if (!current || current.stopped) return;
  const summary = summaryFor(current);
  const patch = {
    on: current.enabled,
    status_text: statusText(current, summary),
    state: !current.groups.length || summary.waiting === current.groups.length
      ? "waiting"
      : summary.allPaused ? "paused" : "heating",
    target_temp: current.cfg.target,
    rooms: summary.rooms.join(", ") || "—",
    details: summary.details.join("\n") || "No rooms detected yet",
    room_rows: summary.roomRows,
    unassigned: current.unassigned,
  };
  const roomTemp = average(summary.temperatures);
  const setpoint = average(summary.setpoints);
  const correction = average(summary.corrections);
  patch.temperature = roomTemp === null ? "" : roomTemp;
  patch.valve_setpoint = setpoint === null ? "" : setpoint;
  patch.correction = correction === null ? "" : correction;

  current.api.updateDeviceState(STATUS_ID, patch);

  const subtitle = subtitleFor(current, summary);
  if (subtitle === current.subtitle) return;
  current.subtitle = subtitle;
  // metadata.subtitle is metadata, not state: upsert only when it changes.
  current.api.registerDevice({
    id: STATUS_ID,
    name: "Adaptive Thermostat",
    type: "thermostat",
    capabilities: ["on"],
    state: patch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "thermostat",
      subtitle,
      ui: STATUS_UI,
    },
  });
}

// ── Event handling ───────────────────────────────────────────────────────────

function handleEvent(current, event) {
  if (!current || current.stopped || !event || !event.deviceId) return;
  const id = String(event.deviceId);
  if (!current.groups.some((group) => group.id === id ||
      group.sensorIds.includes(id) || group.windowIds.includes(id))) return;
  const before = current.mirror.get(id);
  const previous = before && before.values[TARGET_KEY];
  const previousPower = before && before.values[POWER_KEY];
  noteMirror(current, event);

  const group = current.groups.find((entry) => entry.id === id);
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
      log("info", `${group.room}: TRV target changed to ${incoming}°C by hand — leaving it alone`);
    }
  }
  if (group && event.state && POWER_KEY in event.state) {
    const incomingPower = temperature(event.state[POWER_KEY]);
    const issuedPower = group.lastIssuedPower;
    // lastIssuedPower is in-memory and empty after a restart. Compare against
    // the mirrored value too, so the first power report after a restart is not
    // mistaken for someone turning the valve by hand.
    if (incomingPower != null && (previousPower != null && incomingPower !== previousPower) &&
        (issuedPower === null || incomingPower !== issuedPower)) {
      group.powerOverrideUntil = now + current.cfg.overrideMs;
      group.lastIssuedPower = null;
      log("info", `${group.room}: heating switched ${incomingPower === 0 ? "off" : "on"} by hand — leaving it alone`);
    }
  }
  publish(current);
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  stop();
  const cfg = readConfig(config || (api.getConfig && api.getConfig()));
  state = {
    api,
    cfg,
    mirror: new Map(),
    groups: [],
    unassigned: 0,
    unsupported: 0,
    enabled: readEnabled(),
    subtitle: "Waiting for the hub's device list",
    timer: null,
    disposers: [],
    stopped: false,
    now: () => Date.now(), // test seam
  };

  api.registerDevice({
    id: STATUS_ID,
    name: "Adaptive Thermostat",
    type: "thermostat",
    capabilities: ["on"],
    state: {
      on: state.enabled,
      status_text: "Waiting for thermostats",
      state: "paused",
      target_temp: cfg.target,
      rooms: "—",
      valve_setpoint: "",
      details: "No rooms detected yet",
      room_rows: [],
      unassigned: 0,
    },
    metadata: { virtual: true, kind: "intelligence", icon: "thermostat", subtitle: state.subtitle, ui: STATUS_UI },
  });

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      writeEnabled(current.enabled);
      publish(current);
      log("info", current.enabled ? "Enabled from the app" : "Paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction(async (action) => {
      const current = state;
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) return { ok: false, message: "Adaptive Thermostat is paused — switch it on first." };

      const ready = current.groups.filter((group) => group.info && group.info.canCorrect);
      if (!ready.length) {
        const first = current.groups[0];
        const message = !first
          ? current.unassigned > 0
            ? `${current.unassigned} thermostat${current.unassigned === 1 ? "" : "s"} without a room — assign rooms in the app.`
            : "No thermostats with a target temperature found. Give your TRVs a room in the app."
          : first.info && first.info.windowOpen
            ? "Window open — heating is off in every room."
            : first.note || "Waiting for temperature readings.";
        return { ok: false, message };
      }
      const info = ready[0].info;
      const prefix = ready.length > 1 ? `${ready.length} rooms ready. ` : "";
      return {
        ok: true,
        message: `${prefix}Room ${formatTemp(info.roomTemp)}°C, TRV ${formatTemp(info.trvTemp)}°C — correction ${formatTemp(info.result.correction)}°C, TRV target ${formatTemp(info.result.target)}°C.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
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
