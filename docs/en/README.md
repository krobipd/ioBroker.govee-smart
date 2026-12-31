# Govee Smart

Controls Govee Wi-Fi devices from ioBroker: light strips, bulbs and panels, thermometers,
hygrometers and air quality monitors, smart plugs, battery buttons and remotes, and appliances such
as heaters, humidifiers, aroma diffusers, kettles, ice makers, fans and air purifiers.

The adapter talks to your devices **locally whenever it can**. A light with the local API enabled
answers on your own network in milliseconds, and the cloud is never allowed to overwrite what the
device just said locally. The cloud fills in what only it knows — device names, capabilities,
scenes and snapshots — and takes over control for devices that have no local API at all.

## What you get for what you enter

Everything is optional: with nothing entered, the lights on your network are found and switched
locally; a free Govee API key adds names, capabilities, scenes, snapshots and segments; your Govee
account adds real-time status — what each step brings in detail is on the wiki page
[Setup](https://github.com/krobipd/ioBroker.govee-smart/wiki/Setup).

**The local API has to be switched on per device, in the Govee Home app** (device settings → LAN
Control). Without it, that device is controlled through the cloud — which works, but takes a few
seconds per command and is rate-limited by Govee.

## Setting it up

1. Install the adapter and create an instance.
2. Open the instance settings. The **Connection** card walks you through the three tiers above and
   tells you what is working and what is not — including a login test that really logs in rather
   than just checking the form.
3. If Govee asks for a verification code (it does that for a new client), the card asks you for it.
   Nothing else is needed; the adapter remembers the login across restarts so no further codes are
   sent.
4. Devices appear under `devices.<model>-<id>` — the model and the last four characters of the
   device's own ID, for example `devices.h61be-525f`. Should two devices of one model end in the same
   four characters, the second one gets its whole ID. Groups you created in the Govee app appear
   under `groups.`.

## Your devices

The settings page shows every device as a card: model, address, whether it is reachable, and the ways
it runs over — LAN, Govee account, API.

- **Find lights** decides where the search for lights goes: the network search and the addresses you
  entered, only the network search, or only the addresses you entered. With a Govee account the
  network search also asks the address the account knows for each light.
- **Add a light by its IP address** when the network search does not reach it — for example when
  ioBroker runs in Docker or the light sits in another network. The adapter asks that address once and
  the light answers with its model. A light's card changes or removes the address.
- **Delete** on a card removes the device with its datapoints. It stays out, even when Govee or the
  network search lists it again, until you tick it under **Excluded devices…** or add its address
  again.
- When a device or datapoint goes, a datapoint you record (History, InfluxDB, SQL) stays — unless
  **Delete datapoints** is on. With **Delete the history data too** its recorded data goes as well.

## Updating from 2.x

Version 3.0.0 gives every device a new object ID once: `devices.h61be_525f` becomes
`devices.h61be-525f`, with a hyphen like the other device adapters of this developer. The move
happens by itself at the first start: values, recording settings, rooms, functions and aliases move
along, and recorded history continues in its old series. Scripts and visualizations that use the old
IDs must be updated.

If you record with the sql adapter, restart it once after the update to 3.3.0 — from any older version.

## Reporting a problem

Open the adapter's **Expert** tab, press **Diagnostics**, pick the device and press the button:
the adapter builds a report and your browser saves it as a file. Attach that file to a GitHub
issue — the device-support form asks for exactly this file.

The device list offers every device, reachable or not — a report is wanted precisely when
something misbehaves. A report writes no datapoint.

The report is **pseudonymised**: IP addresses, mail addresses, device names, your own snapshot and DIY
names and hardware ids are replaced by stable markers, and credentials never appear at all. The same
real value always maps to the same marker inside one file, so the report stays followable without
carrying anything about your home.

A report is what lets a device be added or a bug found without anyone needing your hardware. If it
does not contain enough to do that, the report is at fault, not you — please say so in the issue.

## Where to read more

The wiki has the detail, in English and German:

- **Setup** — the three tiers, the local API, verification codes, what to do when a channel stays off
- **Behavior** — which channel handles what, how reachability is decided, what happens when the cloud is down
- **State tree** — every datapoint, what writes it and what you may write yourself
- **Scenes and snapshots** — scenes, DIY scenes, cloud snapshots and locally saved snapshots
- **Segments** — segment control, the detection wizard, cut strips and manual segment lists
- **Groups** — how Govee app groups behave here
- **Sensors and appliances** — readings, events and what the cloud limits mean
- **Devices** — every supported model, generated from the adapter's own catalogue

→ <https://github.com/krobipd/ioBroker.govee-smart/wiki>

## Device not listed?

Send a diagnostics report and the model gets added. That is what the report exists for — the
catalogue grows from user reports, and no hardware needs to change hands.
