"use strict";

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

let dataDir;
const previousDataDir = process.env.DOIMUS_DATA;
before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bt-test-"));
  process.env.DOIMUS_DATA = dataDir;
});
after(() => {
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

const STATUS_ID = "doimus-adaptive-thermostat";

const BASE = {
  target_temperature_c: 22,
  min_correction_c: -3,
  max_correction_c: 3,
  setpoint_step_c: 0.5,
  interval_seconds: 60,
  override_minutes: 30,
  echo_tolerance_c: 0.25,
  window_open_delay_minutes: 0,
};

const AUTO = { target_temperature_c: 22, window_open_delay_minutes: 0 };

// Fake hub API: every handler is a single slot with a real disposer, and
// subscribing is answered immediately with the snapshot (as the hub does).
function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    disposed: 0,
    logs: [],
    notifications: [],
    subscribeCount: 0,
    handlers: { command: null, action: null, snapshot: null, event: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    onCommand: slot("command"),
    onAction: slot("action"),
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    subscribeDeviceEvents: () => {
      h.subscribeCount++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
    notify: (title, body, data, options) => h.notifications.push({ title, body, data, options }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  h.commandsTo = (id) => h.commands.filter((c) => c.id === id);
  h.clearCommands = () => (h.commands.length = 0);
  return h;
}

function trv(overrides = {}, roomName) {
  return {
    id: "trv-1",
    name: "Radiator TRV",
    type: "thermostat",
    room: roomName,
    capabilities: ["temperature", "target_temp", "heating_state", "min_target_temp", "max_target_temp"],
    state: { temperature: 20, target_temp: 21, heating_state: 1, ...overrides },
  };
}

function room(temp = 21.5, id = "room-1", roomName) {
  return {
    id,
    name: id === "room-1" ? "Room sensor" : `Sensor ${id}`,
    type: "sensor",
    room: roomName,
    capabilities: ["temperature"],
    state: { temperature: temp },
  };
}

function contact(open, id = "window-1", roomName) {
  return {
    id,
    name: id === "window-1" ? "Window" : `Contact ${id}`,
    type: "sensor",
    room: roomName,
    capabilities: ["contact"],
    state: { contact: open },
  };
}

function presenceFeeder(occupied = true) {
  return {
    id: "presence-1",
    name: "Phone",
    type: "sensor",
    capabilities: ["occupancy", "presence_feeder"],
    state: { occupancy: occupied ? 1 : 0 },
    metadata: { virtual: true, person_id: "alex" },
  };
}

function peopleAtHome(count) {
  return {
    id: "people-at-home",
    name: "People at home",
    type: "sensor",
    capabilities: ["people_home"],
    state: { people_home: count },
    metadata: { virtual: true, hidden: true },
  };
}

function weather(temp = 16) {
  return {
    id: "weather-core",
    name: "Weather",
    type: "sensor",
    capabilities: ["temperature"],
    state: { temperature: temp },
    metadata: { virtual: true, hidden: true },
  };
}

function forecast(max = 31, min = 20) {
  return {
    id: "weather-core-forecast-1",
    name: "Forecast Day 1",
    type: "sensor",
    capabilities: ["temperature_max", "temperature_min"],
    state: { temperature_max: max, temperature_min: min },
    metadata: { virtual: true, hidden: true },
  };
}

function daikinAc(overrides = {}, roomName = "Living room") {
  return {
    id: "daikin-ac",
    name: "Daikin AC",
    type: "air_conditioner",
    room: roomName,
    capabilities: ["on", "temperature", "target_temp", "mode"],
    state: { on: true, mode: 3, temperature: 25, target_temp: 24, ...overrides },
  };
}

function onectaAc(overrides = {}, roomName = "Living room") {
  return {
    id: "onecta-ac",
    name: "Onecta AC",
    type: "air_conditioner",
    room: roomName,
    capabilities: ["on", "temperature", "target_temp", "heating_mode", "heating_state", "mode"],
    state: {
      on: true, mode: 3, heating_mode: 2, heating_state: 2, temperature: 25, target_temp: 24,
      ...overrides,
    },
  };
}

function nestAc(overrides = {}, roomName = "Living room") {
  return {
    id: "nest-ac",
    name: "Nest AC",
    type: "air_conditioner",
    room: roomName,
    capabilities: ["temperature", "target_temp", "heating_state", "heating_mode", "humidity"],
    state: {
      temperature: 26, target_temp: 23, heating_mode: 2, heating_state: 1, humidity: 50,
      ...overrides,
    },
  };
}

const event = (deviceId, state) => ({ deviceId, state });

async function enterAway(h) {
  h.emit(event("people-at-home", { people_home: 0 }));
  return h.action("adaptive.away.confirm");
}

function boot(
  config = BASE,
  devices = [
    trv({}, "Living room"),
    room(21.5, "room-1", "Living room"),
    contact(false, "window-1", "Living room"),
  ],
) {
  const h = harness(config, devices);
  plugin.start(config, h.api);
  return h;
}

function twoRooms() {
  return [
    trv({}, "Living room"),
    room(21.5, "room-1", "Living room"),
    contact(false, "window-1", "Living room"),
    {
      ...trv({}, "Kitchen"),
      id: "trv-2",
      name: "Kitchen TRV",
      state: { temperature: 20, target_temp: 21, heating_state: 1 },
    },
    room(21.5, "room-2", "Kitchen"),
  ];
}

describe("virtual coordinator", () => {
  test("registers one card with a master switch and read-only detail rows", () => {
    const h = boot();
    const card = h.card();
    assert.strictEqual(card.metadata.virtual, true);
    assert.deepStrictEqual(card.capabilities, ["on"]);
    assert.strictEqual(card.metadata.subtitle, "Correcting 1 room to 22°C");
    const rows = card.metadata.ui.sections[0].rows;
    assert.deepStrictEqual(
      rows.map((r) => [r.type, r.key]),
      [
        ["value", "status_text"],
        ["value", "target_temp"],
        ["value", "temperature"],
        ["value", "outdoor_temp"],
        ["value", "forecast_high"],
        ["table", "room_rows"],
        ["button", "adaptive.away.confirm"],
      ],
    );
    assert.strictEqual(card.metadata.ui.sections[0].title, undefined);
    assert.strictEqual(h.status().rooms, "Living room");
    plugin.stop();
  });

  test("the master switch turns heating off and back on", () => {
    const h = boot();
    h.clearCommands();
    h.command(STATUS_ID, "on", false);
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 0 },
    ]);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.status().state, "paused");
    assert.strictEqual(h.status().status_text, "Away — valves off, 22°C target kept");
    assert.strictEqual(h.subtitle(), "Paused — valves off, 22°C target kept");

    h.emit(event("window-1", { contact: true }));
    assert.strictEqual(h.commandsTo("trv-1").length, 1); // already off

    h.command(STATUS_ID, "on", true);
    assert.strictEqual(h.commandsTo("trv-1").length, 1); // window still open
    h.emit(event("window-1", { contact: false }));
    assert.deepStrictEqual(h.commandsTo("trv-1").pop(), {
      id: "trv-1", key: "heating_state", value: 1,
    });
    assert.strictEqual(h.status().state, "heating");
    assert.strictEqual(h.status().status_text, "Heating to 22°C");
    plugin.stop();
  });

  test("room rows read as off while paused and show a setpoint when heating", () => {
    const h = boot();
    const rows = () => h.status().room_rows;
    assert.strictEqual(rows()[0].state, "Heat");
    assert.strictEqual(rows()[0].set, "22");

    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.strictEqual(rows()[0].state, "Off");
    assert.strictEqual(rows()[0].set, "Off");
    assert.match(rows()[0].detail, /window open, heating off/);
    assert.strictEqual(rows()[0].reason, "Window open, heating off");
    assert.deepStrictEqual(h.commandsTo("trv-1").map((c) => c.key), ["heating_state"]);
    assert.strictEqual(h.commandsTo("trv-1")[0].value, 0);

    h.emit(event("window-1", { contact: false }));
    assert.deepStrictEqual(h.commandsTo("trv-1").map((c) => c.key), ["heating_state", "heating_state"]);
    assert.strictEqual(rows()[0].state, "Heat");
    assert.strictEqual(rows()[0].set, "22");
    plugin.stop();
  });

  test("setConfig restarts with the new target", () => {
    const h = boot();
    plugin.setConfig({ ...BASE, target_temperature_c: 23 });
    assert.strictEqual(h.subscribeCount, 2);
    assert.strictEqual(h.commandsTo("trv-1").pop().value, 23);
    assert.strictEqual(h.status().target_temp, 23);
    plugin.stop();
  });
});

describe("power state and manual control", () => {
  test("an open window cuts power even without a room sensor", () => {
    const h = boot(BASE, [
      trv({}, "Living room"),
      { id: "room-1", type: "sensor", room: "Living room", capabilities: ["temperature"], state: {} },
      contact(false, "window-1", "Living room"),
    ]);
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 0 },
    ]);
    assert.strictEqual(h.status().state, "waiting");
    plugin.stop();
  });

  test("a hand-set target still yields to an open window", () => {
    const h = boot();
    plugin.__setNow(() => Date.now() + 10000);
    h.emit(event("trv-1", { target_temp: 22 }));
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 0 },
    ]);
    assert.strictEqual(h.status().room_rows[0].state, "Off");
    plugin.stop();
  });

  test("an open window cuts power even after a hand power change", () => {
    const h = boot();
    plugin.__setNow(() => Date.now() + 10000);
    h.emit(event("trv-1", { heating_state: 0 }));
    h.emit(event("trv-1", { heating_state: 1 }));
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 0 },
    ]);
    assert.strictEqual(h.status().room_rows[0].state, "Off");
    assert.match(h.status().room_rows[0].detail, /window open, heating off/);
    plugin.stop();
  });

  test("a hand change on heating_state is respected", () => {
    const h = boot();
    plugin.__setNow(() => Date.now() + 10000);
    h.emit(event("trv-1", { heating_state: 0 }));
    h.clearCommands();
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().room_rows[0].state, "Manual");
    plugin.stop();
  });

  test("a power report after a restart is not mistaken for a hand change", () => {
    const h = boot();
    plugin.stop();
    plugin.start(BASE, h.api);
    h.emit(event("trv-1", { heating_state: 1 }));
    plugin.__tick();
    assert.strictEqual(h.status().room_rows[0].state, "Heat");
    assert.ok(!h.logs.some((entry) => /heating switched .* by hand/.test(entry.message)));
    plugin.stop();
  });

  test("an echo of our own power command is not reissued", () => {
    const h = boot();
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.strictEqual(h.commandsTo("trv-1").length, 1);
    h.emit(event("trv-1", { heating_state: 0 }));
    plugin.__tick();
    assert.strictEqual(h.commandsTo("trv-1").length, 1);
    plugin.stop();
  });

  test("a stale target event does not create a manual override", () => {
    const h = boot();
    h.emit(event("trv-1", { target_temp: 21 }));
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 0 },
    ]);
    plugin.stop();
  });

  test("a TRV without heating_state is left alone", () => {
    const h = harness(AUTO, [
      {
        ...trv({}, "Living room"),
        capabilities: ["temperature", "target_temp", "min_target_temp", "max_target_temp"],
      },
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(AUTO, h.api);
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.subtitle(), /1 TRV lacks a heating switch/);
    plugin.stop();
  });

  test("unassigned valves stay visible in the subtitle", () => {
    const h = harness(AUTO, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      { ...trv({}, ""), id: "trv-2" },
    ]);
    plugin.start(AUTO, h.api);
    assert.match(h.subtitle(), /1 thermostat without a room/);
    plugin.stop();
  });

  test("the master switch survives a config save", () => {
    const h = boot();
    const file = path.join(dataDir, "doimus-adaptive-thermostat.json");
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).enabled, false);
    plugin.setConfig({ ...BASE, target_temperature_c: 23 });
    assert.strictEqual(h.card().state.on, false);
    assert.strictEqual(h.status().on, false);
    h.command(STATUS_ID, "on", true);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).enabled, true);
    plugin.stop();
  });

  test("testConfig reports a paused processor", async () => {
    const h = boot();
    h.command(STATUS_ID, "on", false);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /paused/);
    h.command(STATUS_ID, "on", true);
    plugin.stop();
  });
});

describe("hub-room grouping", () => {
  test("pairs each TRV with its own room's sensors and contacts", () => {
    const h = harness(AUTO, twoRooms());
    plugin.start(AUTO, h.api);
    assert.strictEqual(plugin.__status().groups, 2);
    assert.deepStrictEqual(plugin.__status().rooms, ["Kitchen", "Living room"]);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [{ id: "trv-1", key: "target_temp", value: 22 }]);
    assert.deepStrictEqual(h.commandsTo("trv-2"), [{ id: "trv-2", key: "target_temp", value: 22 }]);
    assert.strictEqual(h.status().rooms, "Kitchen, Living room");
    assert.strictEqual(h.subtitle(), "Correcting 2 rooms to 22°C");
    assert.match(h.status().details, /Living room · Radiator TRV: room 21.5°C, valve reads 20°C → set to 22°C/);
    plugin.stop();
  });

  test("averages several sensors in one room and ORs its contacts", () => {
    const devices = [
      trv({}, "Living room"),
      room(21, "room-1", "Living room"),
      room(22, "room-2", "Living room"),
      contact(false, "window-1", "Living room"),
      contact(true, "window-2", "Living room"),
    ];
    const h = harness(AUTO, devices);
    plugin.start(AUTO, h.api);
    assert.strictEqual(h.status().temperature, 21.5);
    assert.deepStrictEqual(h.commandsTo("trv-1").map((c) => c.key), ["heating_state"]);
    assert.strictEqual(h.commandsTo("trv-1")[0].value, 0);
    assert.match(h.subtitle(), /1 window open, heating off/);
    h.emit(event("window-2", { contact: false }));
    assert.deepStrictEqual(h.commandsTo("trv-1").map((c) => c.key), ["heating_state", "heating_state", "target_temp"]);
    assert.strictEqual(h.commandsTo("trv-1").at(-2).value, 1);
    plugin.stop();
  });

  test("roomless TRVs collapse into one note instead of phantom groups", () => {
    const h = harness(AUTO, [
      trv(),
      { ...trv(), id: "trv-2", name: "Second TRV" },
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(AUTO, h.api);
    assert.strictEqual(plugin.__status().groups, 0);
    assert.strictEqual(h.commands.length, 0);
    assert.strictEqual(h.subtitle(), "No rooms ready — 2 thermostats without a room");
    assert.match(h.status().details, /2 thermostats without a room — assign rooms in the app/);
    plugin.stop();
  });

  test("a sensor in another room is never borrowed", () => {
    const h = harness(AUTO, [trv({}, "Living room"), room(21.5, "room-1", "Kitchen")]);
    plugin.start(AUTO, h.api);
    assert.strictEqual(h.commands.length, 0);
    assert.match(h.status().details, /no room sensor in this room/);
    plugin.stop();
  });
});

describe("hub rooms are the only source of grouping", () => {
  test("device names never create rooms", () => {
    const devices = [
      { ...trv({ temperature: 19 }), name: "Finestra Salotto", room: "" },
      { ...room(20.5, "sensor-1"), name: "Porta Salotto", room: "" },
    ];
    const h = harness(AUTO, devices);
    plugin.start(AUTO, h.api);
    assert.strictEqual(plugin.__status().groups, 0);
    assert.strictEqual(h.commands.length, 0);
    assert.strictEqual(h.status().state, "waiting");
    assert.strictEqual(h.status().temperature, "");
    assert.strictEqual(h.status().correction, "");
    assert.strictEqual(h.subtitle(), "No rooms ready — 1 thermostat without a room");
    assert.match(
      h.status().details,
      /1 thermostat without a room — assign rooms in the app/,
    );
    plugin.stop();
  });

  test("a null room is not treated as a room", () => {
    const h = harness(AUTO, [trv({}, null), room(20.5, "sensor-1", "Kitchen")]);
    plugin.start(AUTO, h.api);
    assert.strictEqual(plugin.__status().groups, 0);
    assert.strictEqual(h.commands.length, 0);
    plugin.stop();
  });

  test("any sensor in the assigned room is used, whatever its name", () => {
    const h = harness(AUTO, [
      trv({ temperature: 19 }, "Salotto"),
      { ...room(20.5, "sensor-1", "Salotto"), name: "Balcone Salotto" },
      contact(false, "window-1", "Salotto"),
    ]);
    plugin.start(AUTO, h.api);
    assert.deepStrictEqual(plugin.__status().rooms, ["Salotto"]);
    assert.strictEqual(h.commandsTo("trv-1").pop().value, 22);
    assert.match(h.status().details, /Salotto · Radiator TRV: room 20.5°C, valve reads 19°C → set to 22°C/);
    plugin.stop();
  });

  test("a mismatched name never borrows another room's sensor", () => {
    const devices = [
      { ...trv({ temperature: 19 }, "Kitchen"), name: "Radiator Camera" },
      { ...room(20.5, "room-1", "Kitchen"), name: "Porta Salotto" },
      { ...trv({ temperature: 19 }, "Living room"), id: "trv-2", name: "Radiator Kitchen" },
      { ...room(18, "room-2", "Living room"), name: "Camera" },
    ];
    const h = harness(AUTO, devices);
    plugin.start(AUTO, h.api);
    assert.deepStrictEqual(plugin.__status().rooms, ["Kitchen", "Living room"]);
    assert.strictEqual(h.commandsTo("trv-1").pop().value, 22);
    assert.strictEqual(h.commandsTo("trv-2").pop().value, 23);
    plugin.stop();
  });
});

describe("external sensor correction", () => {
  test("room below target with a colder TRV keeps the room target as the setpoint", () => {
    const h = boot();
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 22 },
    ]);
    const status = h.status();
    assert.strictEqual(status.temperature, 21.5);
    assert.strictEqual(status.target_temp, 22);
    assert.strictEqual(status.correction, 0);
    assert.strictEqual(status.state, "heating");

    h.clearCommands();
    plugin.__tick();
    assert.strictEqual(h.commands.length, 0);
    plugin.stop();
  });

  test("a cold valve reading never pulls the setpoint below the room target while heating", () => {
    const cfg = { ...BASE, target_temperature_c: 19.5 };
    const h = boot(cfg, [
      trv({ temperature: 16.9, target_temp: 17.5 }, "Children"),
      room(18.7, "room-1", "Children"),
      contact(false, "window-1", "Children"),
    ]);
    assert.deepStrictEqual(h.commandsTo("trv-1").at(-1), {
      id: "trv-1", key: "target_temp", value: 19.5,
    });
    const row = h.status().room_rows[0];
    assert.strictEqual(row.state, "Heat");
    assert.strictEqual(row.offset, "0");
    assert.match(row.detail, /room 18\.7°C, valve reads 16\.9°C → set to 19\.5°C/);
    assert.doesNotMatch(row.detail, /sensor offset/);
    plugin.stop();
  });

  test("room reaching the target closes the valve, with hysteresis before heating again", () => {
    const cfg = { ...BASE, target_temperature_c: 19.5 };
    const h = boot(cfg, [
      trv({ temperature: 16.9, target_temp: 19.5 }, "Children"),
      room(18.7, "room-1", "Children"),
      contact(false, "window-1", "Children"),
    ]);
    assert.strictEqual(h.status().room_rows[0].state, "Heat");

    h.clearCommands();
    h.emit(event("room-1", { temperature: 19.6 })); // still inside the band
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().room_rows[0].state, "Heat");

    h.emit(event("room-1", { temperature: 19.8 })); // above the band: stop
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    assert.strictEqual(h.status().room_rows[0].state, "Idle");
    assert.strictEqual(h.status().room_rows[0].offset, "—");
    assert.match(h.status().room_rows[0].reason, /room at target/i);

    h.clearCommands();
    h.emit(event("room-1", { temperature: 19.4 })); // still inside the band: stay idle
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().room_rows[0].state, "Idle");

    h.emit(event("room-1", { temperature: 19.2 })); // below the band: heat again
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 19.5 },
    ]);
    assert.strictEqual(h.status().room_rows[0].state, "Heat");
    plugin.stop();
  });

  test("an idle setpoint tracks the valve's reading down so it cannot re-open itself", () => {
    const cfg = { ...BASE, target_temperature_c: 19.5 };
    const h = boot(cfg, [
      trv({ temperature: 16.9, target_temp: 19.5 }, "Children"),
      room(19.8, "room-1", "Children"),
      contact(false, "window-1", "Children"),
    ]);
    assert.deepStrictEqual(h.commandsTo("trv-1").at(-1), {
      id: "trv-1", key: "target_temp", value: 16,
    });
    h.clearCommands();
    plugin.__setNow(() => Date.now() + 11 * 60 * 1000);
    h.emit(event("trv-1", { temperature: 15.4 })); // valve cools while idle
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 14.5 },
    ]);
    assert.strictEqual(h.status().room_rows[0].state, "Idle");
    plugin.stop();

    // A larger close drop pushes the idle setpoint further below the reading:
    // 16.9 - 2 = 14.9 rounds DOWN to 14.5, against 16 on the default 0.5.
    const wider = boot({ ...cfg, valve_drop_c: 2 }, [
      trv({ temperature: 16.9, target_temp: 19.5 }, "Children"),
      room(19.8, "room-1", "Children"),
      contact(false, "window-1", "Children"),
    ]);
    assert.deepStrictEqual(wider.commandsTo("trv-1").at(-1), {
      id: "trv-1", key: "target_temp", value: 14.5,
    });
    assert.strictEqual(wider.status().room_rows[0].state, "Idle");
    plugin.stop();
  });

  test("cooling away from a warm unit reading never raises the setpoint above the cooling target", () => {
    const cfg = { ...BASE, target_temperature_c: 22, cooling_target_c: 24 };
    const h = harness(cfg, [
      daikinAc({ temperature: 28, target_temp: 23 }),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(cfg, h.api);
    assert.deepStrictEqual(h.commandsTo("daikin-ac"), [
      { id: "daikin-ac", key: "target_temp", value: 24 },
    ]);
    assert.strictEqual(h.status().room_rows[0].state, "Cool");
    plugin.stop();
  });

  test("setpoint rounding keeps the lead while calling and closes when satisfied", () => {
    const cfg = { ...BASE, target_temperature_c: 22 };
    const heating = harness(cfg, [
      trv({ temperature: 21.2, target_temp: 21 }, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(cfg, heating.api);
    // Calling: 21.2 + 1 = 22.2 rounds UP to 22.5, not down to 22.0
    assert.deepStrictEqual(heating.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 22.5 },
    ]);
    plugin.stop();

    const idle = harness(cfg, [
      trv({ temperature: 20.2, target_temp: 21 }, "Living room"),
      room(22.8, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(cfg, idle.api);
    // Satisfied: 20.2 - 0.5 = 19.7 rounds DOWN to 19.5
    assert.deepStrictEqual(idle.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 19.5 },
    ]);
    plugin.stop();
  });

  test("a fresh group does not rewrite a target the mirror already holds", () => {
    const h = boot(undefined, [
      trv({ target_temp: 22 }, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().correction, 0);
    plugin.stop();
  });

  test("a stale snapshot echo does not re-issue a command already in effect", () => {
    const h = boot();
    assert.strictEqual(h.commandsTo("trv-1").pop().value, 22);
    h.clearCommands();
    h.handlers.snapshot([
      trv({ target_temp: 21 }, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    plugin.stop();
  });

  test("the valve lead is configurable, so a calling setpoint can hold nearer the unit's reading", () => {
    // A room 0.4 °C below the target: the default lead of 1 °C is the larger
    // term, so the unit is asked for 20.4 + 1 = 21.4, which rounds UP to 21.5.
    const devices = [
      trv({ temperature: 20.4, target_temp: 20 }, "Kitchen"),
      room(19.1, "room-1", "Kitchen"),
      contact(false, "window-1", "Kitchen"),
    ];
    const withLead = boot({ ...BASE, target_temperature_c: 19.5 }, devices);
    assert.strictEqual(withLead.commandsTo("trv-1")[0].value, 21.5);
    plugin.stop();

    // A lead of 0 leaves the lag term to decide, so the unit is asked for
    // 20.4 + 0.4 = 20.8, which rounds UP to 21 — nearer the room target.
    const withoutLead = boot({ ...BASE, target_temperature_c: 19.5, valve_lead_c: 0 }, devices);
    assert.strictEqual(withoutLead.commandsTo("trv-1")[0].value, 21);
    plugin.stop();
  });

  test("a zero valve lead still never pulls the setpoint below the room target", () => {
    const cfg = { ...BASE, target_temperature_c: 19.5, valve_lead_c: 0 };
    const h = boot(cfg, [
      trv({ temperature: 16.9, target_temp: 17.5 }, "Children"),
      room(18.7, "room-1", "Children"),
      contact(false, "window-1", "Children"),
    ]);
    assert.deepStrictEqual(h.commandsTo("trv-1").at(-1), {
      id: "trv-1", key: "target_temp", value: 19.5,
    });
    assert.strictEqual(h.status().room_rows[0].state, "Heat");
    plugin.stop();
  });

  test("room colder than TRV: raise the setpoint, clamped to the configured limits", () => {
    const h = boot(BASE, [
      trv({ temperature: 23 }, "Living room"),
      room(19, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    assert.strictEqual(h.commandsTo("trv-1")[0].value, 25); // -3 clamp
    assert.strictEqual(h.status().correction, -3);

    const tight = { ...BASE, max_correction_c: 1.2 };
    const h2 = boot(tight, [
      trv({ temperature: 20, target_temp: 20 }, "Living room"),
      room(26, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    assert.strictEqual(h2.commandsTo("trv-1")[0].value, 19.5);
    assert.strictEqual(h2.status().correction, 0);
    plugin.stop();
  });

  test("the derived setpoint stays inside the TRV's advertised range", (t) => {
    t.after(() => plugin.stop());
    const cfg = { ...BASE, min_correction_c: -10, max_correction_c: 10 };
    const h = harness(cfg, [
      trv(
        { temperature: 20, target_temp: 21, min_target_temp: 18, max_target_temp: 24 },
        "Living room",
      ),
      room(10, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(cfg, h.api);
    const last = h.commandsTo("trv-1").at(-1);
    assert.ok(last, "a correction was issued");
    assert.ok(last.value <= 24 && last.value >= 18, `setpoint ${last.value} inside 18–24`);
  });

  test("missing readings publish a waiting subtitle and command nothing", () => {
    const h = boot(BASE, [
      trv({}, "Living room"),
      { id: "room-1", type: "sensor", room: "Living room", state: {} },
      contact(false, "window-1", "Living room"),
    ]);
    assert.strictEqual(h.commands.length, 0);
    assert.strictEqual(h.subtitle(), "Waiting for room sensors");
    assert.strictEqual(h.status().state, "waiting");
    plugin.stop();
  });
});

describe("battery-friendly smoothing", () => {
  test("small jitter within the deadband is not re-sent", () => {
    const h = boot();
    assert.strictEqual(h.commandsTo("trv-1").length, 1);
    h.clearCommands();
    plugin.__setNow(() => Date.now() + 11 * 60 * 1000);
    // room 22.0 stays inside the deadband around the 22 target: no flip
    h.emit(event("room-1", { temperature: 22 }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().room_rows[0].set, "22");

    // room 22.5 crosses the deadband: the valve is asked to close
    h.emit(event("room-1", { temperature: 22.5 }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 19.5 },
    ]);
    assert.strictEqual(h.status().room_rows[0].set, "19.5");
    plugin.stop();
  });

  test("setpoint changes wait for the minimum interval", () => {
    const h = boot();
    h.clearCommands();
    plugin.__setNow(() => Date.now());
    // A warmer valve reading asks for a higher lead while still calling for heat
    h.emit(event("trv-1", { temperature: 22 })); // wanted 23, 1.0 away from 22
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().room_rows[0].set, "22");

    plugin.__setNow(() => Date.now() + 11 * 60 * 1000);
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 23 },
    ]);
    plugin.stop();
  });

  test("a move of 2 °C or more bypasses the interval", () => {
    const cfg = { ...BASE, max_correction_c: 5 };
    const h = boot(cfg, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    h.clearCommands();
    plugin.__setNow(() => Date.now());
    h.emit(event("trv-1", { temperature: 26 })); // lead 1 above 26, capped 3 above target
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 25 },
    ]);
    plugin.stop();
  });

  test("Away and coming home bypass the interval", async () => {
    const cfg = { ...BASE, follow_presence: true };
    const h = harness(cfg, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(1),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    plugin.__setNow(() => Date.now());
    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);

    h.clearCommands();
    h.emit(event("people-at-home", { people_home: 1 }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 22 },
    ]);
    plugin.stop();
  });

  test("deadband and interval can be tuned", () => {
    const h = boot({ ...BASE, setpoint_deadband_c: 0, min_setpoint_interval_minutes: 0 });
    plugin.__setNow(() => Date.now());
    h.clearCommands();
    h.emit(event("room-1", { temperature: 22 })); // at target with no band: close
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 19.5 },
    ]);
    plugin.stop();
  });
});

test("open contact pauses, closed contact restores the corrected target", () => {
  const h = boot();
  h.emit(event("window-1", { contact: true }));
  assert.deepStrictEqual(h.commandsTo("trv-1").pop(), { id: "trv-1", key: "heating_state", value: 0 });
  assert.strictEqual(h.status().state, "paused");
  assert.match(h.subtitle(), /1 window open, heating off/);

  h.emit(event("window-1", { contact: false }));
  assert.deepStrictEqual(h.commandsTo("trv-1").pop(), { id: "trv-1", key: "heating_state", value: 1 });
  assert.strictEqual(h.status().state, "heating");
  assert.strictEqual(h.subtitle(), "Correcting 1 room to 22°C");
  plugin.stop();
});

describe("open-window debounce", () => {
  const devices = () => [
    trv({}, "Living room"),
    room(21.5, "room-1", "Living room"),
    contact(false, "window-1", "Living room"),
  ];

  test("waits the default 5 minutes before an open window turns heating off", () => {
    const config = { target_temperature_c: 22 };
    const h = harness(config, devices());
    plugin.start(config, h.api);
    let now = Date.now();
    plugin.__setNow(() => now);
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.match(h.status().room_rows[0].detail, /window open — waiting 5 min before heating off/);

    now += 4 * 60000 + 59000;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.notifications.length, 0);

    now += 1000;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 0 },
    ]);
    assert.deepStrictEqual(h.notifications.map((n) => n.body), [
      "Living room: window open — heating off",
    ]);
    plugin.stop();
  });

  test("a brief window opening does nothing and sends no notification", () => {
    const config = { ...BASE, window_open_delay_minutes: 5 };
    const h = harness(config, devices());
    plugin.start(config, h.api);
    let now = Date.now();
    plugin.__setNow(() => now);
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    now += 2 * 60000;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    h.emit(event("window-1", { contact: false }));
    now += 10 * 60000;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.notifications.length, 0);
    plugin.stop();
  });

  test("the open-window delay is configurable and closing restores at once", () => {
    const config = { ...BASE, window_open_delay_minutes: 10 };
    const h = harness(config, devices());
    plugin.start(config, h.api);
    let now = Date.now();
    plugin.__setNow(() => now);
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    now += 9 * 60000;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    now += 60000;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 0 },
    ]);
    h.emit(event("window-1", { contact: false }));
    assert.deepStrictEqual(h.commandsTo("trv-1").at(-1), {
      id: "trv-1", key: "heating_state", value: 1,
    });
    plugin.stop();
  });

  test("an open window turns off only the thermostat in its own room", () => {
    const config = BASE;
    const h = harness(config, [...twoRooms(), contact(false, "window-2", "Kitchen")]);
    plugin.start(config, h.api);
    h.clearCommands();
    h.emit(event("window-2", { contact: true }));
    assert.deepStrictEqual(h.commandsTo("trv-2"), [
      { id: "trv-2", key: "heating_state", value: 0 },
    ]);
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.match(h.subtitle(), /1 window open, heating off/);
    assert.strictEqual(h.status().room_rows.find((r) => r.room === "Living room").state, "Heat");
    assert.strictEqual(h.status().room_rows.find((r) => r.room === "Kitchen").state, "Off");

    h.emit(event("window-2", { contact: false }));
    assert.deepStrictEqual(h.commandsTo("trv-2").at(-1), {
      id: "trv-2", key: "heating_state", value: 1,
    });
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    plugin.stop();
  });
});

describe("safe commands", () => {
  test("a device without target_temp is never treated as a thermostat", async () => {
    const limited = trv({}, "Living room");
    limited.capabilities = ["temperature"];
    const h = boot(BASE, [
      limited,
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    assert.strictEqual(plugin.__status().groups, 0);
    assert.strictEqual(h.commands.length, 0);
    assert.strictEqual(h.status().state, "waiting");
    assert.match(h.subtitle(), /No thermostats found/);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /No thermostats with a target temperature found/);
    plugin.stop();
  });

  test("a water heater and an air conditioner are neither valves nor room sensors", () => {
    const heater = {
      id: "ariston-heater", name: "Ariston Heater", type: "thermostat", room: "Laundry",
      capabilities: ["power", "target_temp", "heating_state", "mode", "smart"],
      state: { temperature: 54, target_temp: 40 },
    };
    const ac = {
      id: "daikin-ac", name: "Daikin", type: "thermostat", room: "Living room",
      capabilities: ["on", "temperature", "target_temp", "heating_mode", "heating_state", "mode"],
      state: { temperature: 30, target_temp: 24 },
    };
    const h = boot(BASE, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      heater,
      ac,
    ]);
    assert.deepStrictEqual(plugin.__status().rooms, ["Living room"]);
    assert.strictEqual(h.status().rooms, "Living room");
    assert.strictEqual(h.status().temperature, 21.5);
    assert.strictEqual(h.commandsTo("ariston-heater").length, 0);
    assert.strictEqual(h.commandsTo("daikin-ac").length, 0);
    assert.match(h.status().details, /^Living room ·/);
    plugin.stop();
  });

  test("a hand change wins only in its own room", () => {
    let now = Date.parse("2026-01-01T12:00:00Z");
    const config = { ...AUTO, target_temperature_c: 22 };
    const h = harness(config, twoRooms());
    plugin.start(config, h.api);
    plugin.__setNow(() => new Date(now));
    assert.strictEqual(h.commandsTo("trv-1")[0].value, 22);

    // Hardware rounding of our own command: not a manual override.
    h.emit(event("trv-1", { target_temp: 20.6 }));
    h.clearCommands();
    plugin.__tick();
    assert.strictEqual(h.commandsTo("trv-1").length, 0);
    assert.strictEqual(h.status().state, "heating");

    // A human sets 19 °C on one TRV: leave that room alone, keep the other.
    now += 5000;
    h.emit(event("trv-1", { target_temp: 19 }));
    h.clearCommands();
    plugin.__tick();
    assert.strictEqual(h.commandsTo("trv-1").length, 0);
    assert.strictEqual(h.commandsTo("trv-2").length, 0); // already at setpoint
    assert.strictEqual(h.status().state, "heating");
    assert.match(h.status().details, /Living room · Radiator TRV: room 21.5°C — setpoint changed by hand, left alone/);

    now += 31 * 60000;
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 22 },
    ]);
    plugin.stop();
  });

  test("testConfig reports the live correction, even with auto setup", async () => {
    const h = harness(AUTO, twoRooms());
    plugin.start(AUTO, h.api);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /2 rooms ready/);
    assert.match(result.message, /correction 0°C, TRV target 22°C/);
    plugin.stop();
  });

  test("testConfig explains what is missing when nothing was detected", async () => {
    const h = harness(AUTO, [trv()]);
    plugin.start(AUTO, h.api);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /thermostat without a room — assign rooms in the app/);
    plugin.stop();
  });

  test("testConfig waits for the device list instead of blaming missing rooms", async () => {
    const h = harness(AUTO, twoRooms());
    h.api.subscribeDeviceEvents = () => { h.subscribeCount++; };
    plugin.start(AUTO, h.api);
    const pending = await h.action("testConfig");
    assert.strictEqual(pending.ok, false);
    assert.match(pending.message, /device list/);
    h.handlers.snapshot(twoRooms());
    const ready = await h.action("testConfig");
    assert.strictEqual(ready.ok, true);
    assert.match(ready.message, /2 rooms ready/);
    plugin.stop();
  });
});

describe("air conditioners", () => {
  test("cooling uses the cooling target, corrects the setpoint and reads as Cool", () => {
    const cfg = { ...BASE, target_temperature_c: 22, cooling_target_c: 24 };
    const h = harness(cfg, [
      daikinAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(cfg, h.api);
    assert.deepStrictEqual(h.commandsTo("daikin-ac"), [
      { id: "daikin-ac", key: "target_temp", value: 22.5 },
    ]);
    const status = h.status();
    assert.strictEqual(status.state, "cooling");
    assert.strictEqual(status.status_text, "Cooling to 24°C");
    assert.strictEqual(status.target_temp, 24);
    assert.strictEqual(status.correction, 1.5);
    assert.strictEqual(h.subtitle(), "Correcting 1 room to 24°C");
    assert.strictEqual(status.room_rows[0].state, "Cool");
    assert.strictEqual(status.room_rows[0].set, "22.5");
    assert.match(
      status.room_rows[0].detail,
      /Living room · Daikin AC: room 26.5°C, unit reads 25°C → set to 22.5°C \(sensor offset 1.5°C from the room target\)/,
    );
    plugin.stop();
  });

  test("without a cooling target the room target is used in cooling too", () => {
    const h = harness(BASE, [
      daikinAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    assert.deepStrictEqual(h.commandsTo("daikin-ac"), [
      { id: "daikin-ac", key: "target_temp", value: 20.5 },
    ]);
    assert.strictEqual(h.status().status_text, "Cooling to 22°C");
    plugin.stop();
  });

  test("heating mode uses the room target and reads as Heat", () => {
    const h = harness(BASE, [
      daikinAc({ mode: 2, temperature: 21, target_temp: 20 }),
      room(19.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    assert.deepStrictEqual(h.commandsTo("daikin-ac"), [
      { id: "daikin-ac", key: "target_temp", value: 23.5 },
    ]);
    assert.strictEqual(h.status().status_text, "Heating to 22°C");
    assert.strictEqual(h.status().room_rows[0].state, "Heat");
    plugin.stop();
  });

  test("an open window switches the AC off via `on` and restores it on close", () => {
    const h = harness(BASE, [
      onectaAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.deepStrictEqual(h.commandsTo("onecta-ac"), [
      { id: "onecta-ac", key: "on", value: false },
    ]);
    assert.strictEqual(h.status().room_rows[0].state, "Off");
    assert.strictEqual(h.status().room_rows[0].set, "Off");
    assert.match(h.subtitle(), /1 window open, cooling off/);

    h.emit(event("onecta-ac", { on: false }));
    plugin.__tick();
    assert.strictEqual(h.status().room_rows[0].state, "Off");

    h.emit(event("window-1", { contact: false }));
    assert.deepStrictEqual(h.commandsTo("onecta-ac"), [
      { id: "onecta-ac", key: "on", value: false },
      { id: "onecta-ac", key: "on", value: true },
    ]);
    plugin.stop();
  });

  test("the master switch pauses an AC and resumes only one that was on", () => {
    const h = harness(BASE, [
      onectaAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    h.clearCommands();
    h.command(STATUS_ID, "on", false);
    assert.deepStrictEqual(h.commandsTo("onecta-ac"), [
      { id: "onecta-ac", key: "on", value: false },
    ]);
    assert.strictEqual(h.status().status_text, "Away — climate off, 22°C target kept");
    h.clearCommands();
    h.command(STATUS_ID, "on", true);
    assert.deepStrictEqual(h.commandsTo("onecta-ac"), [
      { id: "onecta-ac", key: "on", value: true },
    ]);
    plugin.stop();

    const off = harness(BASE, [
      onectaAc({ on: false, heating_mode: 0, heating_state: 0 }, "Living room"),
      room(26.5, "room-1", "Living room"),
    ]);
    plugin.start(BASE, off.api);
    off.clearCommands();
    off.command(STATUS_ID, "on", false);
    off.command(STATUS_ID, "on", true);
    plugin.__tick();
    assert.deepStrictEqual(off.commandsTo("onecta-ac"), []);
    plugin.stop();
  });

  test("an AC without `on` is switched through heating_mode and restores its mode", () => {
    const h = harness(BASE, [
      nestAc(),
      room(27, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    assert.deepStrictEqual(h.commandsTo("nest-ac"), [
      { id: "nest-ac", key: "target_temp", value: 21 },
    ]);
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.deepStrictEqual(h.commandsTo("nest-ac"), [
      { id: "nest-ac", key: "heating_mode", value: 0 },
    ]);
    h.emit(event("nest-ac", { heating_mode: 0 }));
    plugin.__tick();
    assert.strictEqual(h.status().room_rows[0].state, "Off");
    h.emit(event("window-1", { contact: false }));
    assert.deepStrictEqual(h.commandsTo("nest-ac").at(-1), {
      id: "nest-ac", key: "heating_mode", value: 2,
    });
    plugin.stop();
  });

  test("a hand power change pauses AC control for the override period", () => {
    const h = harness(BASE, [
      daikinAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    plugin.__setNow(() => Date.now() + 10000);
    h.emit(event("daikin-ac", { on: false }));
    h.clearCommands();
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("daikin-ac"), []);
    assert.strictEqual(h.status().room_rows[0].state, "Manual");
    plugin.stop();
  });

  test("an open window cuts AC power even after a hand power change", () => {
    const h = harness(BASE, [
      daikinAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    plugin.__setNow(() => Date.now() + 10000);
    h.emit(event("daikin-ac", { on: false }));
    h.emit(event("daikin-ac", { on: true }));
    h.clearCommands();
    h.emit(event("window-1", { contact: true }));
    assert.deepStrictEqual(h.commandsTo("daikin-ac"), [
      { id: "daikin-ac", key: "on", value: false },
    ]);
    assert.strictEqual(h.status().room_rows[0].state, "Off");
    plugin.stop();
  });

  test("fan-only and auto-range modes do not rewrite the setpoint", () => {
    const fan = harness(BASE, [
      daikinAc({ mode: 1, temperature: 26, target_temp: 23 }),
      room(27, "room-1", "Living room"),
    ]);
    plugin.start(BASE, fan.api);
    assert.deepStrictEqual(fan.commandsTo("daikin-ac"), []);
    assert.strictEqual(fan.status().room_rows[0].state, "Paused");
    assert.match(fan.status().room_rows[0].detail, /fan only, setpoint not adjusted/);
    plugin.stop();

    const range = harness(BASE, [
      nestAc({
        heating_mode: 3,
        target_temp_low: 20,
        target_temp_high: 26,
        temperature: 26,
        target_temp: 23,
      }),
      room(27, "room-1", "Living room"),
    ]);
    plugin.start(BASE, range.api);
    assert.deepStrictEqual(range.commandsTo("nest-ac"), []);
    assert.strictEqual(range.status().room_rows[0].state, "Paused");
    assert.match(range.status().room_rows[0].detail, /auto range, setpoint not adjusted/);
    plugin.stop();
  });

  test("an AC without a power control is reported and left alone", () => {
    const ac = daikinAc();
    ac.capabilities = ["temperature", "target_temp", "mode"];
    const h = harness(BASE, [ac, room(26.5, "room-1", "Living room")]);
    plugin.start(BASE, h.api);
    assert.strictEqual(plugin.__status().groups, 0);
    assert.deepStrictEqual(h.commands, []);
    assert.match(h.subtitle(), /1 air conditioner lacks a power control/);
    assert.match(h.status().details, /1 air conditioner without a power control — left alone/);
    plugin.stop();
  });

  test("testConfig reports an AC as unit", async () => {
    const cfg = { ...BASE, cooling_target_c: 24 };
    const h = harness(cfg, [daikinAc(), room(26.5, "room-1", "Living room")]);
    plugin.start(cfg, h.api);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /Room 26.5°C, unit 25°C — correction 1.5°C, unit target 22.5°C/);
    plugin.stop();
  });
});

describe("away with presence", () => {
  test("off mode follows people_home when the away option is on", async () => {
    const cfg = { ...BASE, follow_presence: true, away_mode: "off" };
    const h = harness(cfg, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(2),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    assert.strictEqual(h.status().state, "heating");

    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 0 },
    ]);
    assert.strictEqual(h.status().state, "paused");
    assert.match(h.status().status_text, /^Away — nobody home/);
    assert.match(h.subtitle(), /^Away — nobody home/);
    assert.match(h.status().room_rows[0].detail, /away, nobody home/);

    h.clearCommands();
    h.emit(event("people-at-home", { people_home: 1 }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 1 },
    ]);
    assert.strictEqual(h.status().state, "heating");
    assert.strictEqual(h.status().room_rows[0].state, "Heat");
    plugin.stop();
  });

  test("off mode pauses an AC and restores it when someone returns", async () => {
    const cfg = { ...BASE, follow_presence: true, away_mode: "off" };
    const h = harness(cfg, [
      onectaAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(1),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("onecta-ac"), [
      { id: "onecta-ac", key: "on", value: false },
    ]);
    h.clearCommands();
    h.emit(event("people-at-home", { people_home: 2 }));
    assert.deepStrictEqual(h.commandsTo("onecta-ac"), [
      { id: "onecta-ac", key: "on", value: true },
    ]);
    plugin.stop();
  });

  test("eco mode holds the Away heating target instead of switching off", async () => {
    const cfg = { ...BASE, follow_presence: true };
    const h = harness(cfg, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(2),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    assert.strictEqual(h.status().state, "heating");
    assert.strictEqual(h.status().status_text, "Eco — nobody home, holding 16°C");
    assert.strictEqual(h.subtitle(), "Eco — nobody home, holding 16°C");
    assert.strictEqual(h.status().target_temp, 16);
    assert.strictEqual(h.status().room_rows[0].state, "Eco");
    assert.strictEqual(h.status().room_rows[0].set, "16");
    assert.match(h.status().room_rows[0].detail, /set to 16°C.*eco, nobody home/);
    assert.strictEqual(h.status().room_rows[0].reason, "Eco, nobody home — room at target");
    h.clearCommands();
    h.emit(event("people-at-home", { people_home: 1 }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 22 },
    ]);
    assert.strictEqual(h.status().state, "heating");
    assert.strictEqual(h.status().room_rows[0].state, "Heat");
    plugin.stop();
  });

  test("eco mode holds a cold TRV at the Away target while its room is below it", async () => {
    const cfg = { ...BASE, follow_presence: true, away_temperature_c: 17 };
    const h = harness(cfg, [
      trv({ temperature: 14.4 }, "Bedroom"),
      room(16.1, "room-1", "Bedroom"),
      contact(false, "window-1", "Bedroom"),
      peopleAtHome(1),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 17 },
    ]);
    assert.strictEqual(h.status().room_rows[0].set, "17");
    assert.strictEqual(h.status().room_rows[0].offset, "0");
    assert.match(h.status().room_rows[0].detail, /set to 17°C — eco, nobody home/);
    plugin.stop();
  });

  test("eco mode stops a cooling AC that reads above the Away target", async () => {
    const cfg = { ...BASE, follow_presence: true, away_cooling_target_c: 28 };
    const h = harness(cfg, [
      onectaAc({ temperature: 31 }, "Living room"),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(1),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("onecta-ac"), [
      { id: "onecta-ac", key: "target_temp", value: 31.5 },
    ]);
    assert.strictEqual(h.status().room_rows[0].set, "31.5");
    plugin.stop();
  });

  test("eco mode never sets a TRV above the Away heating target", async () => {
    const cfg = { ...BASE, follow_presence: true };
    const h = harness(cfg, [
      trv({ temperature: 22 }, "Living room"),
      room(20.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(1),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    assert.strictEqual(h.status().room_rows[0].set, "16");
    assert.strictEqual(h.status().room_rows[0].offset, "—");
    assert.match(h.status().room_rows[0].detail, /set to 16°C — eco, nobody home/);
    plugin.stop();
  });

  test("eco mode uses the Away cooling target for a cooling AC", async () => {
    const cfg = { ...BASE, follow_presence: true, away_cooling_target_c: 30 };
    const h = harness(cfg, [
      onectaAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(1),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("onecta-ac"), [
      { id: "onecta-ac", key: "target_temp", value: 30 },
    ]);
    assert.strictEqual(h.status().state, "cooling");
    assert.strictEqual(h.status().status_text, "Eco — nobody home, holding 30°C");
    assert.strictEqual(h.status().room_rows[0].state, "Eco");
    h.clearCommands();
    h.emit(event("people-at-home", { people_home: 1 }));
    assert.deepStrictEqual(h.commandsTo("onecta-ac"), [
      { id: "onecta-ac", key: "target_temp", value: 20.5 },
    ]);
    plugin.stop();
  });

  test("people_home zero is ignored when the option is off", () => {
    const h = harness(BASE, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(2),
      presenceFeeder(true),
    ]);
    plugin.start(BASE, h.api);
    h.clearCommands();
    h.emit(event("people-at-home", { people_home: 0 }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().state, "heating");
    plugin.stop();
  });

  test("does not treat zero as away without a presence feeder", () => {
    const cfg = { ...BASE, follow_presence: true };
    const h = harness(cfg, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(0),
    ]);
    plugin.start(cfg, h.api);
    h.clearCommands();
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().state, "heating");
    plugin.stop();
  });
});

describe("away confirmation", () => {
  const NOW = 1_000_000_000;
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;

  function confirmHarness(config = {}) {
    const cfg = { ...BASE, follow_presence: true, ...config };
    const h = harness(cfg, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(1),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    plugin.__setNow(() => NOW);
    h.clearCommands();
    h.notifications.length = 0;
    return h;
  }

  test("waits for the prompt window, asks once, and starts Away on confirm", async () => {
    const h = confirmHarness();
    h.emit(event("people-at-home", { people_home: 0 }));
    assert.strictEqual(h.notifications.length, 0);
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().away_pending, true);
    assert.match(h.status().status_text, /nobody home, Away awaiting confirmation/);
    assert.match(h.subtitle(), /nobody home, Away awaiting confirmation/);

    const uiRows = h.card().metadata.ui.sections.flatMap((section) => section.rows);
    const awayButton = uiRows.find((row) => row.key === "adaptive.away.confirm");
    assert.ok(awayButton, "the detail UI carries an Away confirm button");
    assert.strictEqual(awayButton.invoke, "action");
    assert.strictEqual(awayButton.primary, true);
    assert.deepStrictEqual(awayButton.visible_when, {
      state_key: "away_pending",
      equals: true,
    });

    plugin.__setNow(() => NOW + 15 * MIN - 1);
    plugin.__tick();
    assert.strictEqual(h.notifications.length, 0);
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);

    plugin.__setNow(() => NOW + 15 * MIN);
    plugin.__tick();
    assert.strictEqual(h.notifications.length, 1);
    const sent = h.notifications[0];
    assert.strictEqual(sent.title, "Adaptive Thermostat");
    assert.match(sent.body, /Nobody home for 15 min/);
    assert.strictEqual(sent.data.deviceId, STATUS_ID);
    assert.strictEqual(sent.options.actions.length, 1);
    assert.strictEqual(sent.options.actions[0].title, "Switch to Away");
    assert.strictEqual(sent.options.actions[0].action, "adaptive.away.confirm");
    assert.ok(sent.options.actions[0].ttlSeconds >= 11 * 3600);
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);

    plugin.__tick();
    assert.strictEqual(h.notifications.length, 1);

    const result = await h.action("adaptive.away.confirm");
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    assert.strictEqual(h.status().away_pending, false);
    assert.strictEqual(h.status().status_text, "Eco — nobody home, holding 16°C");
    plugin.stop();
  });

  test("starts Away automatically after 12 hours if the prompt is unanswered", () => {
    const h = confirmHarness();
    h.emit(event("people-at-home", { people_home: 0 }));
    plugin.__setNow(() => NOW + 12 * HOUR - 1);
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.match(h.status().status_text, /Away awaiting confirmation/);

    plugin.__setNow(() => NOW + 12 * HOUR);
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    assert.strictEqual(h.status().status_text, "Eco — nobody home, holding 16°C");
    plugin.stop();
  });

  test("returning home resets the episode and a later zero asks again", () => {
    const h = confirmHarness();
    h.emit(event("people-at-home", { people_home: 0 }));
    plugin.__setNow(() => NOW + 15 * MIN);
    plugin.__tick();
    assert.strictEqual(h.notifications.length, 1);

    h.emit(event("people-at-home", { people_home: 1 }));
    plugin.__setNow(() => NOW + 20 * MIN);
    h.emit(event("people-at-home", { people_home: 0 }));
    plugin.__setNow(() => NOW + 30 * MIN);
    plugin.__tick();
    assert.strictEqual(h.notifications.length, 1);
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);

    plugin.__setNow(() => NOW + 35 * MIN);
    plugin.__tick();
    assert.strictEqual(h.notifications.length, 2);
    plugin.stop();
  });

  test("confirming after someone returned is rejected", async () => {
    const h = confirmHarness();
    h.emit(event("people-at-home", { people_home: 0 }));
    plugin.__setNow(() => NOW + 15 * MIN);
    plugin.__tick();
    assert.strictEqual(h.notifications.length, 1);

    h.emit(event("people-at-home", { people_home: 1 }));
    h.clearCommands();
    const result = await h.action("adaptive.away.confirm");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /Someone is home/);
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);
    assert.strictEqual(h.status().state, "heating");
    plugin.stop();
  });

  test("without notifications Away starts after the ask window instead of waiting 12 hours", () => {
    const h = confirmHarness({ notify: false });
    h.emit(event("people-at-home", { people_home: 0 }));
    plugin.__setNow(() => NOW + 15 * MIN - 1);
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), []);

    plugin.__setNow(() => NOW + 15 * MIN);
    plugin.__tick();
    assert.strictEqual(h.notifications.length, 0);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    plugin.stop();
  });

  test("persists the zero episode and prompt across a plugin restart", async () => {
    const T0 = Date.now();
    const cfg = { ...BASE, follow_presence: true };
    const baseDevices = [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ];
    const h1 = harness(cfg, [...baseDevices, peopleAtHome(1), presenceFeeder(true)]);
    plugin.start(cfg, h1.api);
    plugin.__setNow(() => T0);
    h1.clearCommands();
    h1.notifications.length = 0;
    h1.emit(event("people-at-home", { people_home: 0 }));
    plugin.__setNow(() => T0 + 15 * MIN);
    plugin.__tick();
    assert.strictEqual(h1.notifications.length, 1);
    plugin.stop();

    const h2 = harness(cfg, [...baseDevices.map((device) => ({ ...device })), peopleAtHome(0), presenceFeeder(true)]);
    plugin.start(cfg, h2.api);
    h2.clearCommands();
    h2.notifications.length = 0;
    plugin.__setNow(() => T0 + 20 * MIN);
    plugin.__tick();
    assert.strictEqual(h2.notifications.length, 0);
    assert.match(h2.status().status_text, /Away awaiting confirmation/);

    plugin.__setNow(() => T0 + 12 * HOUR);
    h2.clearCommands();
    plugin.__tick();
    assert.deepStrictEqual(h2.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    plugin.stop();
  });

  test("pre-warm is refused while Away awaits confirmation", async () => {
    const h = confirmHarness();
    h.emit(event("people-at-home", { people_home: 0 }));
    const result = await h.action("adaptive.prewarm");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /comfort target is already held/);
    plugin.stop();
  });
});

describe("pre-warm", () => {
  const NOW = 1_000_000_000;

  function prewarmHarness(config, people) {
    return harness(config, [
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(people),
      presenceFeeder(true),
    ]);
  }

  async function startAway(config = {}) {
    const cfg = { ...BASE, follow_presence: true, ...config };
    const h = prewarmHarness(cfg, 1);
    plugin.start(cfg, h.api);
    plugin.__setNow(() => NOW);
    h.clearCommands();
    await enterAway(h);
    return h;
  }

  test("pre-warm holds the comfort target while away, then returns to Away eco", async () => {
    const h = await startAway();
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    assert.strictEqual(h.status().status_text, "Eco — nobody home, holding 16°C");

    h.clearCommands();
    const result = await h.action("adaptive.prewarm");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /Pre-warming/);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 22 },
    ]);
    assert.strictEqual(h.status().status_text, "Pre-warming — nobody home, holding 22°C");
    assert.strictEqual(h.subtitle(), "Pre-warming — nobody home, holding 22°C");
    assert.strictEqual(h.status().room_rows[0].state, "Heat");
    assert.strictEqual(h.status().room_rows[0].reason, "Pre-warming for home");
    assert.match(h.status().room_rows[0].detail, /— pre-warming for home/);

    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "doimus-adaptive-thermostat.json"), "utf8"));
    assert.strictEqual(saved.prewarmUntil, NOW + 60 * 60 * 1000);

    plugin.__setNow(() => NOW + 60 * 60 * 1000 + 1);
    h.clearCommands();
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    assert.strictEqual(h.status().status_text, "Eco — nobody home, holding 16°C");
    plugin.stop();
  });

  test("pre-warm clears itself when someone comes home", async () => {
    const h = await startAway();
    await h.action("adaptive.prewarm");
    h.emit(event("people-at-home", { people_home: 1 }));
    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    assert.strictEqual(h.status().status_text, "Eco — nobody home, holding 16°C");
    plugin.stop();
  });

  test("pre-warm re-enables heating while Away mode is off", async () => {
    const h = await startAway({ away_mode: "off" });
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 0 },
    ]);

    h.clearCommands();
    await h.action("adaptive.prewarm");
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "heating_state", value: 1 },
    ]);
    assert.match(h.status().status_text, /^Pre-warming/);
    plugin.stop();
  });

  test("pre-warm explains when nobody is away", async () => {
    const cfg = { ...BASE, follow_presence: true };
    const h = prewarmHarness(cfg, 1);
    plugin.start(cfg, h.api);
    const result = await h.action("adaptive.prewarm");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /comfort target is already held/);
    plugin.stop();
  });

  test("pre-warm refuses while the master switch is paused", async () => {
    const cfg = { ...BASE, follow_presence: true };
    const h = prewarmHarness(cfg, 0);
    plugin.start(cfg, h.api);
    h.command(STATUS_ID, "on", false);
    const result = await h.action("adaptive.prewarm");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /paused/);
    h.command(STATUS_ID, "on", true);
    plugin.stop();
  });
});

describe("weather planning", () => {
  test("mild outside lowers the heating target", () => {
    const h = harness(BASE, [
      weather(16),
      forecast(20),
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 19.5 },
    ]);
    const status = h.status();
    assert.strictEqual(status.status_text, "Heating to 20°C — mild outside (16°C)");
    assert.strictEqual(status.target_temp, 22);
    assert.strictEqual(status.outdoor_temp, 16);
    assert.strictEqual(status.forecast_high, 20);
    assert.strictEqual(h.subtitle(), "Correcting 1 room to 20°C — mild outside (16°C)");
    assert.match(status.details, /^Weather: 16°C now, high 20°C, low 20°C\./);
    assert.match(
      status.room_rows[0].detail,
      /room 21\.5°C, valve reads 20°C → set to 19\.5°C — mild outside \(16°C\) — room at target/,
    );
    assert.strictEqual(status.room_rows[0].reason, "Mild outside (16°C) — room at target");
    plugin.stop();
  });

  test("cold weather keeps the normal heating target", () => {
    const h = harness(BASE, [
      weather(5),
      forecast(8),
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 22 },
    ]);
    assert.strictEqual(h.status().status_text, "Heating to 22°C — heating target (5°C outside)");
    plugin.stop();
  });

  test("weather and forecast devices are never used as room sensors", () => {
    const h = harness(BASE, [
      { ...weather(16), room: "Living room" },
      { ...forecast(20), room: "Living room" },
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    assert.strictEqual(h.status().temperature, 21.5);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 19.5 },
    ]);
    plugin.stop();
  });

  test("a weather event replans immediately", () => {
    const h = harness(BASE, [
      weather(5),
      forecast(8),
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    assert.strictEqual(h.commandsTo("trv-1").at(-1).value, 22);
    h.clearCommands();
    h.emit(event("weather-core", { temperature: 16 }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 19.5 },
    ]);
    assert.strictEqual(h.status().status_text, "Heating to 20°C — mild outside (16°C)");
    plugin.stop();
  });

  test("pre-cools inside the window before a hot forecast peak", () => {
    const cfg = { ...BASE, cooling_target_c: 25, timezone: "UTC" };
    const h = harness(cfg, [
      weather(28),
      forecast(31),
      daikinAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(cfg, h.api);
    plugin.__setNow(() => Date.parse("2026-12-20T10:00:00Z"));
    plugin.__tick();
    plugin.__setNow(() => Date.parse("2026-12-20T15:00:00Z"));
    h.clearCommands();
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("daikin-ac"), [
      { id: "daikin-ac", key: "target_temp", value: 21.5 },
    ]);
    assert.strictEqual(h.status().state, "cooling");
    assert.strictEqual(h.status().status_text, "Cooling to 23°C — pre-cooling before a 31°C peak");
    assert.match(h.status().room_rows[0].detail, /pre-cooling before a 31°C peak/);
    assert.strictEqual(h.subtitle(), "Correcting 1 room to 23°C — pre-cooling before a 31°C peak");
    plugin.stop();
  });

  test("uses the normal cooling target outside the pre-cooling window", () => {
    const cfg = { ...BASE, cooling_target_c: 25, timezone: "UTC" };
    const h = harness(cfg, [
      weather(28),
      forecast(31),
      daikinAc(),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(cfg, h.api);
    plugin.__setNow(() => Date.parse("2026-12-20T15:00:00Z"));
    plugin.__tick();
    plugin.__setNow(() => Date.parse("2026-12-20T10:00:00Z"));
    h.clearCommands();
    plugin.__tick();
    assert.deepStrictEqual(h.commandsTo("daikin-ac"), [
      { id: "daikin-ac", key: "target_temp", value: 23.5 },
    ]);
    assert.strictEqual(h.status().status_text, "Cooling to 25°C — hot day ahead (max 31°C)");
    plugin.stop();
  });

  test("lifts the cooling target on a mild forecast day", () => {
    const cfg = { ...BASE, cooling_target_c: 25 };
    const h = harness(cfg, [
      weather(22),
      forecast(24),
      daikinAc({ target_temp: 23 }),
      room(26.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(cfg, h.api);
    assert.deepStrictEqual(h.commandsTo("daikin-ac"), [
      { id: "daikin-ac", key: "target_temp", value: 24 },
    ]);
    assert.strictEqual(h.status().status_text, "Cooling to 26°C — mild forecast (max 24°C)");
    plugin.stop();
  });

  test("away eco skips weather planning and restores the planned target on arrival", async () => {
    const cfg = { ...BASE, follow_presence: true };
    const h = harness(cfg, [
      weather(16),
      forecast(20),
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
      peopleAtHome(2),
      presenceFeeder(true),
    ]);
    plugin.start(cfg, h.api);
    assert.strictEqual(h.commandsTo("trv-1").at(-1).value, 19.5);

    h.clearCommands();
    await enterAway(h);
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 16 },
    ]);
    assert.strictEqual(h.status().status_text, "Eco — nobody home, holding 16°C");

    h.clearCommands();
    h.emit(event("people-at-home", { people_home: 1 }));
    assert.deepStrictEqual(h.commandsTo("trv-1"), [
      { id: "trv-1", key: "target_temp", value: 19.5 },
    ]);
    assert.strictEqual(h.status().status_text, "Heating to 20°C — mild outside (16°C)");
    plugin.stop();
  });

  test("an open window on a cooling AC reads as free cooling", () => {
    const h = harness(BASE, [
      weather(20),
      forecast(24),
      onectaAc(),
      room(26.5, "room-1", "Living room"),
      contact(true, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    assert.match(h.status().room_rows[0].detail, /window open, cooling off \(free cooling\)/);
    assert.match(h.status().details, /window open, cooling off/);
    plugin.stop();
  });

  test("testConfig reports the weather-planned correction", async () => {
    const h = harness(BASE, [
      weather(16),
      forecast(20),
      trv({}, "Living room"),
      room(21.5, "room-1", "Living room"),
      contact(false, "window-1", "Living room"),
    ]);
    plugin.start(BASE, h.api);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /correction 0°C, TRV target 19\.5°C/);
    plugin.stop();
  });
});

test("an open window notifies once, not on every tick or event", () => {
  const h = boot();
  h.emit(event("window-1", { contact: true }));
  assert.deepStrictEqual(h.notifications.map((n) => n.body), [
    "Living room: window open — heating off",
  ]);

  plugin.__tick();
  plugin.__tick();
  h.emit(event("room-1", { temperature: 21.7 }));
  h.emit(event("trv-1", { temperature: 20.1 }));
  assert.strictEqual(h.notifications.length, 1);

  h.emit(event("window-1", { contact: false }));
  plugin.__tick();
  assert.deepStrictEqual(h.notifications.map((n) => n.body), [
    "Living room: window open — heating off",
    "Living room: window closed — heating back on",
  ]);
  plugin.stop();
});

test("stop clears the timer, disposes every handler and silences events", () => {
  const h = boot();
  assert.strictEqual(plugin.__status().timerActive, true);
  assert.strictEqual(plugin.__status().disposerCount, 4);
  plugin.stop();
  assert.strictEqual(plugin.__status(), null);
  assert.strictEqual(h.disposed, 4);
  assert.strictEqual(h.handlers.command, null);
  assert.strictEqual(h.handlers.action, null);
  assert.strictEqual(h.handlers.snapshot, null);
  assert.strictEqual(h.handlers.event, null);

  h.clearCommands();
  h.emit(event("window-1", { contact: true }));
  h.command(STATUS_ID, "on", false);
  plugin.__tick(); // no active state: must not write anything
  assert.strictEqual(h.commands.length, 0);
});
