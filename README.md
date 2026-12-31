# <img src="https://cdn.jsdelivr.net/gh/krobipd/ioBroker.govee-smart@main/admin/govee-smart.svg" width="48" align="top" /> ioBroker.govee-smart

**Release:** [![npm version](https://img.shields.io/npm/v/iobroker.govee-smart)](https://www.npmjs.com/package/iobroker.govee-smart) ![stable](https://iobroker.live/badges/govee-smart-stable.svg) ![Installations](https://iobroker.live/badges/govee-smart-installed.svg) [![npm downloads](https://img.shields.io/npm/dt/iobroker.govee-smart)](https://www.npmjs.com/package/iobroker.govee-smart)

**Build:** [![Test and Release](https://github.com/krobipd/ioBroker.govee-smart/actions/workflows/test-and-release.yml/badge.svg)](https://github.com/krobipd/ioBroker.govee-smart/actions/workflows/test-and-release.yml) ![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen) ![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue) [![License](https://img.shields.io/badge/license-MIT-green)](LICENSE) [![Sentry](https://img.shields.io/badge/error%20reporting-Sentry-362d59?logo=sentry&logoColor=white)](https://github.com/ioBroker/plugin-sentry#plugin-sentry)

**Support:** [![Ko-fi](https://img.shields.io/badge/Ko--fi-Support-ff5e5b?logo=ko-fi)](https://ko-fi.com/krobipd) [![PayPal](https://img.shields.io/badge/Donate-PayPal-blue.svg)](https://paypal.me/krobipd)

> [!IMPORTANT]
> This adapter cannot be installed from github

Control all [Govee](https://www.govee.com/) WiFi products from ioBroker — lights, sensors and appliances. Bluetooth-only devices are not supported.

The adapter uses every available Govee channel (LAN, Cloud REST, AWS IoT MQTT, OpenAPI MQTT, App API) and picks whichever delivers the fastest answer for each device. Details in the **[Wiki](https://github.com/krobipd/ioBroker.govee-smart/wiki)**.

---

## Documentation

Full user documentation lives in the **[Wiki](https://github.com/krobipd/ioBroker.govee-smart/wiki)**.

A short guide ships with the adapter: [English](docs/en/README.md) · [Deutsch](docs/de/README.md).

| Topic                                                                       | English                                                                                               | Deutsch                                                                                                 |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Landing page                                                                | [Home](https://github.com/krobipd/ioBroker.govee-smart/wiki/Home)                                     | [Startseite](https://github.com/krobipd/ioBroker.govee-smart/wiki/Startseite)                           |
| Channels, credentials, API key, untested devices                            | [Setup](https://github.com/krobipd/ioBroker.govee-smart/wiki/Setup)                                   | [Einrichtung](https://github.com/krobipd/ioBroker.govee-smart/wiki/Einrichtung)                         |
| Supported models, status meanings, contributing yours                       | [Devices](https://github.com/krobipd/ioBroker.govee-smart/wiki/Devices)                               | [Geräte](https://github.com/krobipd/ioBroker.govee-smart/wiki/Geraete)                                  |
| Every datapoint, where it lands, what it does                               | [State tree](https://github.com/krobipd/ioBroker.govee-smart/wiki/State-Tree)                         | [Datenpunkte](https://github.com/krobipd/ioBroker.govee-smart/wiki/Datenpunkte)                         |
| Thermometers, heaters, kettles, etc. — state tree, updates, troubleshooting | [Sensors and Appliances](https://github.com/krobipd/ioBroker.govee-smart/wiki/Sensors-and-Appliances) | [Sensoren und Appliances](https://github.com/krobipd/ioBroker.govee-smart/wiki/Sensoren-und-Appliances) |
| Lights — segment count, wizard, cut strips, batch commands                  | [Segments](https://github.com/krobipd/ioBroker.govee-smart/wiki/Segments)                             | [Segmente](https://github.com/krobipd/ioBroker.govee-smart/wiki/Segmente)                               |
| Lights — scene library, speed slider, Cloud vs local snapshots              | [Scenes and Snapshots](https://github.com/krobipd/ioBroker.govee-smart/wiki/Scenes-and-Snapshots)     | [Szenen und Snapshots](https://github.com/krobipd/ioBroker.govee-smart/wiki/Szenen-und-Snapshots)       |
| Lights — group fan-out, capability intersection                             | [Groups](https://github.com/krobipd/ioBroker.govee-smart/wiki/Groups)                                 | [Gruppen](https://github.com/krobipd/ioBroker.govee-smart/wiki/Gruppen)                                 |
| Folder naming, startup, diagnostics, troubleshooting                        | [Behavior](https://github.com/krobipd/ioBroker.govee-smart/wiki/Behavior)                             | [Verhalten](https://github.com/krobipd/ioBroker.govee-smart/wiki/Verhalten)                             |

---

## Features

- **Capability-driven** — states are generated from what the Govee API reports for each device, so a model nobody has listed yet still gets its datapoints. Per-model code exists only where a model needs it: a catalog correction where Govee's own data is wrong, a decoder for a device's status frames once they are measured.
- **LAN-first for lights** — UDP multicast discovery, sub-50 ms commands, status updates via AWS IoT MQTT
- **Cloud + MQTT push for sensors and appliances** — readings via the App API, events via the OpenAPI MQTT broker
- **Per-segment color and brightness** for LED strips with the right capability, including batch commands and a visual segment-detection wizard (with a live, correctable strip map) for cut strips
- **Scenes, music mode, gradient toggle** — activated locally via BLE-over-LAN where possible, Cloud fallback otherwise; DIY scenes go through the API
- **Effects in your own colours** — twinkle, breathe, chase and more, with colours, speed and background of your choice, over LAN or the Govee account
- **Cloud and local snapshots** — Govee-app snapshots and ioBroker-side snapshots side by side
- **Groups** — bridge Govee groups into ioBroker with capability intersection across members
- **Diagnostics report per device** — tab Expert → Diagnostics: an anonymised JSON report to attach to a bug report
- **Works without credentials** — LAN-only out of the box, each credential tier unlocks more
- **Rate-limited Cloud usage** — daily and per-minute budgets aligned to Govee's quota

---

## Sentry / Error reporting

**This adapter uses Sentry libraries to automatically report exceptions and code errors to the developers.** Reporting is active by default. It stays off when the ioBroker diagnostics setting is `none` (`diag` in the system configuration), when data reporting is disabled for this instance or its host (`disableDataReporting`), and on CI systems. A report contains the error with its stack trace and technical context such as versions and platform, plus an anonymous installation ID.

For details and how to disable it, see the [Sentry plugin documentation](https://github.com/ioBroker/plugin-sentry#plugin-sentry). Error reporting requires js-controller 3.0 or newer.

## Requirements

- Node.js >= 22
- ioBroker js-controller >= 8.0.2
- ioBroker Admin >= 8.3.31
- A Govee account and at least one Govee WiFi device. LAN control needs a light with LAN mode enabled in the Govee Home app — see Govee's [LAN-supported device list](https://app-h5.govee.com/user-manual/wlan-guide).

---

## Ports

| Port | Protocol | Direction | Purpose |
| --- | --- | --- | --- |
| 4001 | UDP multicast | outgoing | finds the Govee lights on the local network |
| 4002 | UDP | incoming | receives the answers of the Govee lights |
| 4003 | UDP | outgoing | sends commands to a Govee light |

---

## Getting started

The adapter works LAN-only without any credentials. Adding an API key unlocks scenes, segments and appliance control. Adding your Govee email and password adds sensor readings (temperature/humidity via the App API), real-time status push and full group control. See the [Setup page](https://github.com/krobipd/ioBroker.govee-smart/wiki/Setup) for credential levels, how to get an API key, and network requirements.

---

## Device support

Each device shows its test status under `info.tier`. The [Devices page](https://github.com/krobipd/ioBroker.govee-smart/wiki/Devices) lists every supported model and what the status means.

---

## Troubleshooting

Common issues (no devices discovered, empty scenes dropdown, segment colors not changing, limited group commands, delayed status updates) are covered on the Wiki [Behavior](https://github.com/krobipd/ioBroker.govee-smart/wiki/Behavior) / [Verhalten](https://github.com/krobipd/ioBroker.govee-smart/wiki/Verhalten) page.

For anything else, open the adapter's **Expert** tab, press **Diagnostics**, pick the affected device and press the button — your browser saves the report as a file. Attach that file to a [GitHub Issue](https://github.com/krobipd/ioBroker.govee-smart/issues/new/choose); it is far too long to paste into one.

---

## Acknowledgments

This adapter's MQTT authentication and BLE-over-LAN (ptReal) protocol implementation was informed by research from [govee2mqtt](https://github.com/wez/govee2mqtt) by Wez Furlong. Their reverse-engineering of the Govee AWS IoT MQTT protocol and undocumented API endpoints was invaluable.

The effects in your own colours were checked against [ha-govee-led-ble](https://github.com/teh-hippo/ha-govee-led-ble) by teh-hippo (MIT), which writes the same effects over Bluetooth; some effects of the H7025, H60B2 and H7046 come from there.

---

## Changelog

<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->

### **WORK IN PROGRESS**

- New: effects in your own colours, for example twinkle, breathe or chase, with a choice of speed; over LAN or the Govee account; seen so far only on the H612F
- Fixed: the diagnostics report contains the object tree again
- New: the diagnostics report shows what the device itself answers
- Fixed: older lights such as the H6110 switch again when controlled over the Govee account
- Fixed: the colour temperature no longer keeps its old value while the light shows a colour, and the colour no longer shows Govee's placeholder in colour-temperature mode
- New: a white tone set in the Govee app also shows as colour temperature
- Fixed: local snapshots and the segment wizard restore a colour as a colour and a colour temperature as a colour temperature
- Fixed: a device renamed in the Govee app also shows its new name after a restart
- Fixed: a device's IP address is no longer emptied when the adapter starts before it finds the device on the network again
- Fixed: the adapter keeps to the waiting time when Govee reports too many requests
- Improved: the adapter settings page loads about 8 MB less and opens faster
- Fixed: some scenes showed the wrong animation over LAN; confirmed on the H612F with Halloween and Sweet
- Fixed: a music mode chosen over LAN starts the chosen effect, now also with its sensitivity and colour
- New: with a Govee account a light's music mode, sensitivity and automatic colour follow the light's own report, also after a change in the Govee app
- Fixed: a mode chosen right after a colour or another mode stays selected instead of jumping back to ---
- Fixed: a light whose scene list Govee refused with too many requests at the start gets its scenes in the same run
- Fixed: the refresh button of a light is confirmed only when Govee sent all its scene lists
- Fixed: a value a script writes as text, such as "50" for the brightness, reaches the light as meant; an unreadable colour is refused instead of sent as black
- Fixed: a report without a readable value leaves the datapoint as it is instead of showing off, 0 or black
- Fixed: saving or deleting a local snapshot is confirmed only when it worked
- Fixed: a command for several segments with an unreadable part is refused as a whole instead of being sent half
- Fixed: a quick second click in the segment wizard no longer answers a segment you have not seen yet
- Fixed: cancelling or leaving the segment wizard while it starts a measurement now ends that measurement at once
- Changed: catalog corrections now apply without the experimental switch
- New: an untested device says so in the log and asks for a diagnostics report
- Changed: the colour and brightness of each segment carry the segment's number in their name
- New: each Govee app group shows in info.online whether all its members are reachable
- Fixed: the brightness of a light and of its segments uses the range Govee reports for that light, for example 1 to 100
- Changed: scene, snapshot, music and mode lists are now text datapoints
- Changed: each device shows its test status in info.tier; the separate diag folder is gone
- Changed: if you record with the sql adapter, restart it once after the update
- Changed: every brightness in percent carries ioBroker's role for it, level.dimmer instead of level.brightness
- Fixed: the night light brightness of the H7131 heater shows its unit, percent
- Changed: a verification code stays in the settings after use; the adapter no longer clears it and restarts itself
- Changed: the adapter stays within Govee's limits, also after a restart
- Changed: needs js-controller 8.0.2 and Admin 8.3.31
- New: every device shows as a card in the admin's device manager
- New: add a light by its IP address, and change a light's address on its card
- New: setting "Find lights" for how the adapter finds lights in the network
- New: with a Govee account the adapter also finds lights that the network search alone misses
- New: delete a device on its card; it stays out until it is admitted again from the excluded devices
- New: two settings decide whether a deleted datapoint with a recording goes, and whether its recorded data goes with it
- Fixed: a start that fails ends with an error line, and ioBroker starts the instance again
- Changed: temperatures stand in the unit set for the device in the Govee app, °C or °F, and the datapoint names it; °C while the setting is not known
- Changed: the measured temperature comes only with a Govee account; without an account the datapoint goes
- Changed: a sensor reading is written only when its value changes, with the time it was measured
- New: heaters, kettles, the H5106 and the H5140 report their measured temperature themselves; this needs a Govee account
- New: the temperature calibration set in the Govee app counts in the measured temperature
- Fixed: a new sensor datapoint no longer stays at 0 although the sensor reports a value
- New: the datapoints in the object tree carry a description
- Fixed: the battery of the H1741 shows the same level as the bars in the Govee app
- Fixed: lights such as the H6199 and the H605C no longer get a segment they do not have
- Fixed: segments of a light no longer go missing from the object tree
- Fixed: the segments of a light show what the light reports, also right after a start
- Fixed: the log no longer asks for a diagnostics report for a group of the Govee app
- Fixed: a group of the Govee app also shows a member as unreachable that went offline without anyone reporting it
- New: own controls for the laser and the aurora of the H7073 projector, not yet confirmed on a device; this needs a Govee account
- New: the main light and the ring of the H60A6 ceiling light are set one by one as segments; this needs a Govee account
- Changed: the part switches of the H607C and H1252 lamps, such as pillar and base, go over LAN instead of the API
- Changed: new LAN control of single segments for light panels such as the H6061 and for the H60B0 and H60B3 floor lamps, not yet confirmed on a device
- Changed: new control of brightness and colour over the Govee account for older lights such as the H6104, H6159 and the first H6199, not yet confirmed on a device
- Fixed: the H6022 and H6052 lamps no longer show segments
- Fixed: scenes of the H6022 table lamp such as Aurora and Summer, which only glowed red or blinked over LAN, now play
- Fixed: scenes and snapshots of the H60A6 ceiling light start over the API
- Fixed: the full water tank of dehumidifiers such as the H7152 has a translated name and an explanation
- Fixed: an appliance shows its real state again after a failed command, also without a Govee account
- Fixed: a scene, segment or gradient command that could not be sent over LAN is no longer shown as confirmed, and the light is asked for its real state
- Fixed: a device behind a Govee gateway is reachable as long as its gateway is
- Fixed: with a Govee account an unplugged device no longer stays reachable, and a reachable one no longer drops out briefly after a start
- Fixed: the connection card in the settings always shows the current state of the connections, also when one changes while the page opens
- New: humidifiers such as the H7142 and H7145 report their mode, the measured humidity and an empty water tank themselves; this needs a Govee account
- New: the fans H7103, H7105 and H7107 report their speed and the measured temperature themselves; this needs a Govee account
- Fixed: the level of the fan H7102 and the heater H7130 is sent as set instead of always as 0; not yet confirmed on a device
- New: the three lights of the H60B2 tree floor lamp switch over LAN and show their real state
- Fixed: the H601C offers white from 2700 K
- Fixed: the H5310 pool thermometer no longer shows a humidity
- Fixed: the R1250 ceiling light no longer offers two switches that Govee confirms and the light ignores
- Fixed: a group of the Govee app that Govee lists under a number no longer appears as a light
- Fixed: a command no longer reaches the wrong light after the router gave a light's address to another one
- Fixed: state changes that some older lights report over the Govee account are no longer lost
- Fixed: switching the gradient of a light over LAN; confirmed on the H612F
- New: 45 models added as untested, such as the Outdoor String Lights 3 (H3010 to H3013), the galaxy projector H1880 and the ceiling fans with light H1311 and H1312

### 3.2.1 (2026-10-15) — stable

- Fixed: the H1771 table lamp no longer offers a DreamView switch that Govee refuses for this model

### 3.2.0 (2026-10-15)

- New: lights without a local connection switch through your Govee account, faster than through the Cloud
- Changed: a command shows as confirmed only when it really reached the device
- Changed: a group command shows as confirmed only when every light of the group took it
- New: a diagnostics report for each device in the Expert tab, with your personal data replaced by placeholders
- Changed: the datapoint diag.lastExport is removed from every device
- Improved: a device that does not answer no longer holds up the others
- Fixed: a device reached only through the Cloud shows offline while the Cloud is not connected
- Fixed: a heater's target temperature is shown and set in °C, also on models that work in °F
- Fixed: the refresh button of a light is confirmed only when Govee answered
- Changed: an untested model asks for a diagnostics report and never claims that it works
- New: seven models added as untested: Smart Gateway 1s (H5044, R5044), Wi-Fi Gateway (H5151), Smart Light (H610E, H610F), Outdoor String Lights 2 (H7030), Smart Fan (H7108)
- Improved: an outage of a Govee service is shown as a status instead of a stream of warnings
- Fixed: the network address chosen in the settings now applies to every connection to Govee

### 3.1.1 (2026-10-01)

- Fixed: a cloud command that fails because the Govee server name cannot be resolved is sent again within 10 seconds instead of being lost after one try
- Fixed: after a failed command the light's real state is read back right away, so its datapoint no longer stays on the wrong value — also without a Govee account
- Fixed: calls that never reached Govee (DNS or connection errors) no longer use up the daily budget, so an appliance is not blocked for the rest of the day
- Fixed: a group command that only some of its lights took now names the lights that did not switch and why, so a dark light no longer goes unnoticed
- Improved: connection errors in the log are written in plain words, e.g. that the Govee server name could not be resolved and the DNS is the likely cause

### 3.1.0 (2026-10-01)

- Fixed: a rejected background token refresh of the Govee account now counts toward the login protection and asks to check email/password instead of retrying silently
- Fixed: "Test login" in the connection card counts toward the account's login limit (3 per hour) and says when the next test is possible
- Fixed: segment colours and brightness are confirmed only after the command went out — a refused Cloud command no longer leaves them acked
- Fixed: stopping the adapter while it is still starting really stops it — it no longer goes on to search the network or log in to your Govee account afterwards
- Fixed: a light found on the network before the saved data loads keeps its scene speed and remembered libraries after a restart
- Fixed: a group offers only the colour temperatures every member supports, so no member is sent a value outside its range
- Fixed: when Govee no longer accepts the account session, scene, music and DIY libraries, snapshots and groups ask for a fresh login instead of reading as empty
- Fixed: a Cloud rate limit or rejected API key is reported once, with the real waiting time — no longer three times or with a wrong retry hint
- Fixed: moving a 2.x device tree to its new id no longer loses recordings or room assignments when the move fails or is interrupted
- Fixed: a light whose scene library has not loaded yet keeps its `scenes.scene_speed` datapoint, value and recording — a start without saved data deleted and re-created it
- Improved: a restart leaves the object tree untouched when nothing changed, so scripts and history that watch object changes no longer see needless updates
- Fixed: a mode or level dropdown only takes a value the device declares — a fan speed no longer shows `50`, an air purifier's level no longer `0` in Auto mode
- Fixed: the manual device sync after a failed start shows the Cloud connected and stops the pending retry; a device it adds gets its first values without a log warning
- Fixed: a Govee e-mail or password of spaces only counts as not entered — at start, in the sensor hint and in the connection card's test
- Fixed: the refresh button of a light keeps its scene list across restarts and corrects a wrong segment count; devices that are not lights no longer use up Cloud calls
- Fixed: a temperature reading carries °C whichever way it arrives — a model that declares Fahrenheit no longer flips the unit to °F (the value is always °C)
- Fixed: a segment colour above 255 is sent as 255 — it wrapped to 0 before; a segment brightness is rounded like the light's brightness
- Improved: a lamp that is unplugged or unreachable on your network leaves one warning in the log instead of a new warning for every command you send to it
- Fixed: a group that is switched off or set to a colour clears its scene and music dropdowns the same way a single light already does
- Fixed: a heater that declares no temperature unit shows none instead of an invented °F; a command delivered after the device came back shows the value that was sent
- Fixed: an untested model without catalog corrections no longer warns to turn on the experimental switch — it works as it is; the log only asks for a diagnostics report
- Fixed: the settings describe the experimental switch for what it does — it turns on the catalog corrections of untested models; every device appears without it
- Improved: after you press the device sync or the refresh button, the log tells you what it found, for example which new devices were added to the object tree
- Fixed: the connection card words every answer in the admin's language — a full login window shows the time on your own clock, and a repeated login test no longer claims a code was just requested
- Fixed: the music mode read from Govee's state answer showed the mode at that position instead of the reported one; a mode the device never declared is no longer written
- Fixed: the segment detection wizard no longer counts a dark segment at the end when the measurement runs all the way to the longest strip Govee supports
- Improved: appliance modes and levels and the device type show readable names in your ioBroker language; scripts may still write the names Govee uses, such as Auto

### 3.0.1 (2026-09-27)

- Improved: the note the Admin shows before an update to 3.x is short now: the warning, one example old → new and a link to the details

[Older changelogs can be found there](CHANGELOG_OLD.md)

## Support

- [Wiki](https://github.com/krobipd/ioBroker.govee-smart/wiki) — user documentation (EN / DE)
- [GitHub Issues](https://github.com/krobipd/ioBroker.govee-smart/issues) — bug reports, feature requests
- [ioBroker Forum](https://forum.iobroker.net/) — general questions

### Support Development

This adapter is free and open source. If you find it useful, consider buying me a coffee:

[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support-ff5e5b?style=for-the-badge&logo=ko-fi)](https://ko-fi.com/krobipd)
[![PayPal](https://img.shields.io/badge/Donate-PayPal-blue.svg?style=for-the-badge)](https://paypal.me/krobipd)

---

## License

MIT License

Copyright (c) 2026-2027 krobi <krobi@power-dreams.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

_Developed with assistance from Claude.ai_
