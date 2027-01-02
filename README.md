# doimus-adaptive-thermostat

A small, local Doimus **processor** for the TRVs and air conditioners you
already have, for summer and winter. No hardware, account or cloud of its own:
it reads your devices and the hub's weather, writes setpoints back and
publishes one virtual device. It replaces the retired **Climate Planner**.

Referred to [Better Thermostat](https://github.com/KartoffelToby/better_thermostat)
(AGPL-3.0) as a starting reference; this is an independent clean-room
reimplementation for Doimus, extended with air-conditioner comfort and weather
planning. No upstream code included.

## What it does

- **Uses your rooms.** It pairs every TRV (a device advertising `target_temp`,
  `temperature`, `min_target_temp` and a writable `heating_state`) and every air
  conditioner (`air_conditioner` declaring `target_temp`, `temperature` and a
  power key — `on`, `heating_mode` or `heating_state`) with the temperature
  sensors and door/window contacts assigned to the same hub room. Water heaters
  and air conditioners without a power control are neither controlled nor used
  as room sensors. Device names are never used, and no device ids have to be
  typed in.
- **Room-driven setpoint.** A TRV or AC often measures the wrong spot, not the
  room (a window valve can read 2 °C colder than the room sensor). The room
  sensor decides whether the room is below or above the target: while it is
  below, the unit's setpoint stays a lead above the unit's own reading (at
  least the room target) so its valve keeps heating; once the room reaches the
  target, the setpoint drops below the unit's reading so the valve closes.
  Cooling air conditioners are mirrored. A colder unit reading never pulls the
  setpoint below the room target while heating, so the room reaches the
  requested temperature.
- **Battery-friendly smoothing.** The room must leave a small band around the
  target — **Setpoint deadband** (0.5 °C by default, ±0.25 °C) — before heating
  or cooling flips, so a 0.1 °C reading jiggle does not toggle the valve. Small
  setpoint differences are held and a unit gets at most one setpoint change
  per **Minimum minutes between setpoint changes** (10 by default). Away,
  pre-warm, open windows and moves of 2 °C or more still apply immediately.
  This keeps battery TRVs from waking (and lighting their display) on every
  small correction.
- **Winter: mild-weather heating.** When the outside temperature is at least
  **Mild weather above** (15 °C), the heating target drops by **Mild-weather
  heating drop** (2 °C). Cold weather keeps the normal target.
- **Summer: forecast cooling.** On a day whose forecast high reaches **Hot
  forecast** (28 °C), a cooling air conditioner aims at **Pre-cooling target**
  (23 °C) during the pre-cooling window (14:00–17:00 local) and at the normal
  cooling target otherwise. A milder forecast day lifts the cooling target by
  1 °C. Without **Cooling target** set, cooling uses the **Room target**.
- **Mode-aware air conditioners.** An AC in cooling mode uses **Cooling target**
  when set (otherwise **Room target**); heating uses **Room target**. Fan-only,
  dry and range/auto modes leave the setpoint alone. The mode is read from the
  unit's own `heating_mode`/`mode` state.
- **Open-window pause (free cooling).** Any contact in the room reading open for
  at least **Wait before reacting to an open window** (5 minutes by default) turns
  the unit off: `heating_state: 0` for a TRV, or the AC's power key
  (`on: false`, `heating_mode: 0`, …). Opening a window briefly does nothing; that
  delay can be set to 0 to react at once. The setpoint is left alone, so the
  activity history never reads `5 °C → 22 °C`; the hub logs the transition as
  turned off / turned on. Closing the contact restores heating and the active
  target straight away — an AC is restored only if it was on before it was
  switched off.
- **Away with presence.** Turning the master switch off sends every TRV to
  Frost/Off and every AC to off, and keeps the room target untouched, so
  switching it back on resumes the same target. Turn on **Away when nobody is
  home** and the processor follows the hub's `people-at-home` aggregate. When
  `people_home` has stayed at 0 for **Ask to start Away after** (15 minutes by
  default), a push notification asks to switch to Away; tapping its action
  starts Away immediately. If the notification is not answered, Away starts
  automatically after **Start Away automatically after** (12 hours by default)
  with `people_home` still at 0. When someone returns, the processor resumes
  straight to the weather-aware comfort target. With **Send notifications** off
  there is no confirmation button to answer, so Away starts after the ask
  window instead. **Away mode** picks what
  Away does: **Eco** (the default) holds the Away targets — 16 °C for heating,
  28 °C for cooling ACs — instead of turning off, while **Off** sends every unit
  to Frost/Off and keeps the Room target. In Eco a TRV is never asked above the
  Away heating target and a cooling AC is never asked below the Away cooling
  target. Weather
  planning is skipped while Away. Away is ignored while no presence sensor feeds
  the aggregate, so a home without presence sensors never gets stuck in Away.
- **Pre-warm now.** The plugin's **Pre-warm now** action (a button on the
  Adaptive Thermostat screen) holds the normal comfort target — weather planning
  included — instead of Away, so the house is warm when you get home. It clears
  itself as soon as someone is home, or after the **Pre-warm duration**
  (Advanced, 60 minutes by default); it works with both Away modes and does
  nothing while nobody is Away.
- **Manual override.** A hand change on a TRV or AC leaves that room alone for
  the override period. Echoes of our own commands do not count. The safety off
  (an open contact, Away, or the master switch) still wins over a hand power
  change.
- Writes `target_temp` and each device's own power/mode key, only on devices
  declaring them. The card separates the **room target** you asked for from the
  **setpoint** sent to each unit; they differ by the lead or close offset the
  plugin applies to the unit's own reading.
- One virtual thermostat: a master on/off switch, a plain-language Status row
  (`Away — valves off, 21°C target kept`), Outside and Forecast high rows, a
  subtitle (`Correcting 3 rooms to 21°C`) and a published `room_rows` array. The
  app renders it as four aligned columns — room, current temperature, setpoint
  and state (`Heat`, `Cool`, `Idle`, `Off`, `Eco`, `Manual`, `Wait`) — and
  reveals the valve name, its own reading, the sensor offset and a short
  `reason` when a row is tapped.

## How it works

The plugin recomputes each room on every check (**Check interval**, 60 seconds
by default) and on every relevant device event. The room sensor is the source
of truth; the unit's own reading is only used to position its setpoint.

1. **The room sensor decides demand.** The average of the room's temperature
   sensors is compared with the target — the Room target, or the Cooling target
   for an air conditioner, adjusted by weather or Away. With **Setpoint
   deadband** 0.5 °C the room must drop below `target − 0.25` to start heating
   and rise above `target + 0.25` to stop; cooling is mirrored. The demand is
   remembered between ticks, so a 0.1 °C reading jiggle cannot toggle the
   valve. On a fresh start inside the band, demand starts from whether the
   room is below or above the target.
2. **While calling, the setpoint keeps the valve open.** For a TRV it is
   `max(room target, valve reading + max(target − room, Valve lead))`. A window
   valve reading 16.9 °C in an 18.6 °C room aiming at 19.5 °C is set to
   **19.5 °C** — never below the room target because the valve happens to read
   colder. A valve that reads warmer than the room gets **Valve lead** (1 °C)
   above its own reading, so it keeps heating until the room actually reaches
   the target. That lead is why a TRV's setpoint can sit above the room target:
   it is the value the unit needs to stay open, not a temperature you asked
   for. Lower it towards 0 to keep the unit nearer the room target — the room
   then coasts on the lag term and residual heat, so recovery on a cold morning
   is slower. For a cooling AC it is mirrored: `min(cooling target, unit
   reading − max(room − target, Valve lead))`, so a unit reading warmer than the
   room does not raise the setpoint above the cooling target.
3. **When the room is satisfied it is Idle and the valve closes.** The
   setpoint moves just below the unit's reading for heating
   (`reading − Valve close drop`, `reading + Valve close drop` for a cooling
   AC), which makes the unit's own thermostat close its valve. The drop is
   0.5 °C by default; raise it to shut the valve harder, lower it to leave the
   unit's own thermostat in charge sooner. While idle the setpoint follows the
   reading as it cools, so the valve cannot re-open by itself. The room row
   shows `Idle` and the offset as `—`.
4. **Rounding and limits.** The setpoint is snapped to **Setpoint step**
   (0.5 °C) in the direction that keeps the lead while calling (up for heating,
   down for cooling) and the other way when satisfied, so rounding never undoes
   the command. **Smallest/Largest correction** clamp how far a calling
   setpoint may move from the room target; the device's own min/max and the
   Away targets bound the rest. The correction value is how far the calling
   setpoint sits from the room target: `0` when it is the target itself, `—`
   when idle.
5. **Why not subtract the valve's reading?** A TRV near a window or radiator
   measures a different spot than the room, and that gap moves with heating (it
   can read ~2 °C colder when idle and ~2 °C warmer while the radiator runs).
   Subtracting that moving gap from the target pushed the setpoint below the
   requested temperature and held the room short of it (19.5 °C target, 18.7 °C
   room, 16.9 °C valve gave 17.5 °C). Now the room sensor drives the demand and
   the unit's reading only positions its valve relative to the request.
6. **Battery-friendly writes.** Once a setpoint is set, differences within the
   deadband are ignored and a unit gets at most one setpoint change per
   **Minimum minutes between setpoint changes** (10 min by default); a demand
   flip, Away, pre-warm and moves of 2 °C or more apply at once.

Open windows, Away, pre-warm and hand overrides layer on top: they cut or shift
the demand without changing the room target.

## Setup

1. Install the plugin with `devices:read`, `devices:write`, `devices:virtual`
   and `notifications`. It starts on its own; there is no required config.
2. Enable the hub's **Weather** service (API key + coordinates) for
   mild-weather and forecast planning. Without it the standard targets are used;
   outside/forecast rows stay blank.
3. Assign a **room in the app** to each TRV or air conditioner and to the
   temperature sensor (and contact, if any) that belongs with it. A unit
   without a room is left alone and counted as "thermostats without a room".
4. Set the **Room target** if you want something other than 21 °C, and
   optionally a **Cooling target** for air conditioners. Save; the app checks
   the rooms it found and reports what it found.

That's it. The processor card shows which rooms it is handling and why any room
is waiting.

### Fine-tuning

Everything except the room target, the optional cooling target and the
open-window delay is under Advanced: correction limits, rounding step, valve
lead and valve close drop, check interval, override period, echo tolerance,
setpoint deadband, minimum minutes between setpoint changes, mild-weather
threshold and drop, pre-cooling target/threshold/window, the pre-cooling
timezone, the pre-warm duration, the Away confirmation ask window and
automatic-away hours, and **Send notifications** (on by default — push when an
open window turns a thermostat off, when it closes again, and the Away
confirmation ask).
If a room is paired with the wrong sensor, fix its room assignment in the app.

## Limits

- Rooms come only from the hub's device assignments. A TRV or AC without a room
  is never paired by its name: it is counted as "N thermostats without a room"
  and left alone. Any temperature sensor placed in that room is used in the
  average, regardless of its name.
- A valve is controlled only if it declares `target_temp`, `temperature`,
  `min_target_temp` and `heating_state`. An air conditioner is controlled only
  if it is typed `air_conditioner` and declares `target_temp`, `temperature` and
  a power key (`on`, `heating_mode` or `heating_state`). Units without an off
  switch are left alone rather than faked into "off" with a low setpoint.
- Air conditioners in fan-only, dry or auto-range modes (a unit reporting both
  `target_temp_low` and `target_temp_high`) are left with their setpoint
  untouched.
- The hub's forecast is daily, not hourly, so pre-cooling follows the configured
  window on a hot-forecast day rather than an hourly temperature curve.
- There is pre-arrival conditioning only on arrival (or through the manual
  **Pre-warm now** action): the comfort target resumes the moment someone is
  home again, and the hub has no geolocation trigger.
- Adding a new thermostat, sensor, air conditioner or contact needs a plugin
  restart (or a config save) to refresh the device snapshot; live events then
  keep the known rooms current.
- No TPI, PID or MPC: heating/cooling is a room-sensor demand with a small
  deadband, and the unit's own setpoint does the modulation. No schedules.
- Pausing uses the TRV's own Frost/Off mode or the AC's power key; it does not
  use a proprietary "window open" mode if a unit has one.
- The Away confirmation push is best-effort, and its action button is a one-time
  token: if the notification is missed or dismissed, Away still starts
  automatically after the automatic-away window.
- Manual overrides live in memory: a restart resumes from the device mirror.
  The master switch is persisted under `DOIMUS_DATA`, so a restart or config
  save keeps it paused.

## Development

```bash
npm test                # node:test with a fake hub API
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md). Better Thermostat is published by
KartoffelToby under the AGPL-3.0 license and was used as a starting reference;
the two projects share an idea, not code. See [NOTICE](NOTICE).
