# doimus-adaptive-thermostat

A small, local Doimus **processor** for the thermostats you already have. No
hardware, account or cloud of its own: it reads your devices, writes setpoints
back and publishes one virtual device.

Inspired by [Better Thermostat](https://github.com/KartoffelToby/better_thermostat)
(AGPL-3.0). This is a clean-room reimplementation; no upstream code included.

## What it does

- **Uses your rooms.** It pairs every TRV (a device advertising `target_temp`,
  `temperature`, `min_target_temp` and a writable `heating_state`) with the
  temperature sensors and door/window contacts assigned to the same hub room. Water heaters and air
  conditioners also expose `target_temp` but are not room valves: they are
  neither controlled nor used as room sensors. Device names are never used, and
  no device ids have to be typed in.
- **External sensor correction.** A TRV often measures the radiator, not the
  room. The average difference between the room sensors and the TRV is applied
  to the setpoint, clamped and rounded. Room 21.5 °C, TRV 20 °C, target 22 °C →
  TRV target 20.5 °C.
- **Open-window pause.** Any contact in the room reading open sends
  `heating_state: 0` — the same Frost/Off switch the Kasa card shows. The
  setpoint is left alone, so the activity history never reads `5 °C → 20.5 °C`;
  the hub logs the transition as turned off / turned on. The master switch does
  the same. Closing the contact restores heating and the corrected target.
- **Away.** Turning the master switch off sends every TRV to Frost/Off and keeps
  the room target untouched, so switching it back on resumes the same target. To
  automate it, use presence rules on `people-at-home`: `people_home` becomes `0`
  sets `on: false` on **Adaptive Thermostat**, becomes `1` sets `on: true`. The
  card's Status row explains the current state in plain words.
- **Manual override.** A hand change on a TRV leaves that room alone for the
  override period. Echoes of our own commands do not count.
- Writes `heating_state` and `target_temp`, only on devices declaring both.
  The card separates the **room target** you asked for from the **valve
  setpoint** sent to each TRV; they differ when a sensor offset is applied.
- One virtual thermostat: a master on/off switch, a plain-language Status row
  (`Away — valves off, 21°C target kept`), a subtitle (`Correcting 3 rooms to
  21°C`) and a published `room_rows` array. The app
  renders it as four aligned columns — room, current temperature, setpoint and
  state (`Heat`, `Off`, `Manual`, `Wait`) — and reveals the valve name, its own
  reading, the offset and the plain-language reason when a row is tapped.

## Setup

1. Install the plugin with `devices:read`, `devices:write` and
   `devices:virtual`. It starts on its own; there is no required config.
2. Assign a **room in the app** to each TRV and to the temperature sensor (and
   contact, if any) that belongs with it. A TRV without a room is left alone and
   counted as "thermostats without a room".
3. Set the **Room target** if you want something other than 21 °C. Save; the app
   checks the rooms it found and reports what it found.

That's it. The processor card shows which rooms it is handling and why any room
is waiting.

### Fine-tuning

Everything except the room target is under Advanced: correction limits, rounding
step, check interval, override period and echo tolerance.
If a room is paired with the wrong sensor, fix its room assignment in the app.

## Limits

- Rooms come only from the hub's device assignments. A TRV without a room is
  never paired by its name: it is counted as "N thermostats without a room" and
  left alone. Any temperature sensor placed in that room is used in the average,
  regardless of its name.
- A valve is controlled only if it declares `target_temp`, `temperature`,
  `min_target_temp` and `heating_state`. TRVs without an off switch are left
  alone rather than faked into "off" with a low setpoint.
- Adding a new thermostat, sensor or contact needs a plugin restart (or a config
  save) to refresh the device snapshot; live events then keep the known rooms
  current.
- No TPI, PID or MPC: the correction is a fixed, clamped offset. No summer mode,
  weather compensation or schedule.
- Pausing uses the TRV's own Frost/Off mode; it does not use a proprietary
  "window open" mode if the TRV has one.
- Manual overrides live in memory: a restart resumes from the device mirror.
  The master switch is persisted under `DOIMUS_DATA`, so a restart or config
  save keeps it paused.

## Development

```bash
npm test                # node:test with a fake hub API
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md). Upstream Better Thermostat is published by
KartoffelToby under the AGPL-3.0 license; see [NOTICE](NOTICE). The two projects
share an idea, not code.
