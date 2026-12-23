# Contributing to ioBroker.govee-smart

Danke fürs Beitragen! / Thanks for contributing!

GitHub Issues und Pull Requests sind der primäre Weg. Forum-Posts sind willkommen, aber strukturierte Beiträge (Bug-Reports mit Diagnostics, Geräte-Eintragungen, Code) gehören hierher.

GitHub issues and pull requests are the primary path. Forum posts are welcome, but structured contributions (bug reports with diagnostics, device entries, code) belong here.

---

## Add or improve a device entry

Die Geräte-Liste lebt in [`devices.json`](./devices.json) im Repo-Root. Jeder Eintrag entspricht einer Govee-SKU. Status-Stufen siehe [Wiki / Devices](https://github.com/krobipd/ioBroker.govee-smart/wiki/Devices).

The device list lives in [`devices.json`](./devices.json) at the repo root. One entry per Govee SKU. Status tiers are explained in the [Wiki / Devices](https://github.com/krobipd/ioBroker.govee-smart/wiki/Devices) page.

### Workflow

1. **Diagnostics exportieren / Export diagnostics**
   - Adapter installieren, dein Gerät erkennen lassen / install the adapter and let it find your device
   - In den Adapter-Einstellungen den Reiter **Experte** öffnen, **Diagnose** wählen, das Gerät wählen und den Knopf drücken — der Browser speichert die Berichtsdatei / open the **Expert** tab in the adapter settings, pick **Diagnostics**, choose the device and press the button — your browser saves the report file

2. **Issue oder PR / Issue or PR**
   - **Issue** (einfacher, empfohlen wenn du nicht mit GitHub arbeitest): über das [device-support Template](https://github.com/krobipd/ioBroker.govee-smart/issues/new?template=device-support.yml). Wir tragen den Eintrag selbst ein.
   - **Pull Request** (wenn du den Eintrag selbst beitragen willst): Fork, neuer Branch, Änderung an `devices.json`, PR mit der Berichtsdatei im Anhang. / Fork, new branch, change `devices.json`, attach the report file to the PR.

3. **Schema-Check**
   - Lokal: `npm run validate-devices`
   - CI prüft das auch automatisch — du musst nichts extra tun

### Beispiel-Eintrag / Example entry

```json
"HXXXX": {
  "name": "Example Space Heater",
  "type": "heater",
  "status": "reported",
  "since": "2.1.0",
  "quirks": {
    "brokenPlatformApi": true
  }
}
```

(`HXXXX` is a placeholder — use your device's real SKU. This example is illustrative and intentionally not a real catalog entry.)

Felder: `name`, `type`, `status` Pflicht; `since` (semver, ohne `v`-Prefix) und `quirks` optional. Schema-Quelle: [`devices.schema.json`](./devices.schema.json).

Fields: `name`, `type`, `status` required; `since` (semver, no `v` prefix) and `quirks` optional. Schema source: [`devices.schema.json`](./devices.schema.json).

### Status-Schwellen / Status thresholds

- `seed` — extern importiert (homebridge-govee, Govees Modellseite), kein Erfahrungsbericht. Das Gerät erscheint, nennt sich im Log „untested“ und bittet um einen Diagnosebericht. / Imported from an outside source, no user report yet. The device appears, says in the log that it is untested and asks for a diagnostics report.
- `reported` — 1 verifizierter Erfahrungsbericht mit Diagnostics. / One verified user report with diagnostics.
- `verified` — mehrere unabhängige verifizierte Erfahrungsberichte. / Several independent verified user reports.

Ein Quirk gilt bei jedem Status für genau sein Modell — der Status sagt nur, wie gut das Modell bestätigt ist. / A quirk applies to exactly its model whatever the status — the status only says how well the model is confirmed.

Promotion-Pfad: ⚪ → 🟢 → ✅. Linear, jede neue Bestätigung kann hochpromoten.

### Quirk-Felder / Quirk fields

Das Schema ([`devices.schema.json`](./devices.schema.json)) kennt genau diese sechzehn Felder, und jedes wirkt im Code — `npm run validate-devices` liest seine Regeln aus dem Schema. / The schema knows exactly these sixteen fields, and every one acts in the code — `npm run validate-devices` reads its rules from the schema.

| Feld / Field                                                              | Wann verwenden / When to use                                                                                                                         |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `colorTempRange: { min, max }`                                            | API meldet einen Range, real ist enger (z.B. H6022, H60A1)                                                                                           |
| `brokenPlatformApi: true`                                                 | Cloud-Capabilities sind unzuverlässig, Adapter fällt auf LAN-Defaults zurück                                                                         |
| `transportOverrides: { <command>: "cloud"\|"lan" }`                       | Bestimmten Transport pro Operation erzwingen (z.B. Pixel-Matrix-SKUs deren LAN-Bridge Scene-Frames verwirft — H70B3, H70C5)                          |
| `segmentCount: 1..56`                                                     | Die Cloud meldet mehr Segmente als der Streifen hat, und das Gerät korrigiert sich nicht selbst per Status-Push                                      |
| `statusCmdVersion: 1 \| 2`                                                | Die Statusanfrage über das Konto braucht eine andere Protokoll-Version (H6121: 1)                                                                    |
| `brightnessUnit: "%"`                                                     | Govee nennt zur Helligkeit keine Einheit, der Wert ist eine Prozentangabe (z.B. Nachtlicht des H7131)                                                |
| `ignoredCloudCapabilities: ["<instance>", …]`                             | Govee bestätigt einen Befehl mit „success“, das Gerät tut nichts (z.B. H1250, H8120)                                                                 |
| `pushDecoder: "h7127-purifier" \| "h1741-battery" \| "h7131-heater" \| …` | Welcher Decoder den eigenen Status-Push des Geräts in Datenpunkte liest (H7127, H1741, Heizgeräte, Wasserkocher, H5106, H5140; alle Namen im Schema) |
| `sceneEncoding: "h6022"`                                                  | Szenen der Art 5 brauchen über LAN eine eigene Form (H6022)                                                                                          |
| `segmentEncoding: "panel" \| "h60b0"`                                     | Einzelne Segmente werden über LAN anders adressiert als bei einem Streifen (Wandpaneele H6061 …, H60B0)                                              |
| `partSwitches: ["…", "…"]`                                                | Diese Schalter der API schalten je einen Teil der Lampe und gehen über LAN (erster Eintrag = Teil 0; H607C, H1252)                                   |
| `accountBrightnessMin: 20`                                                | Die erste Hardware-Generation (`versionHard` 1.x) zählt Helligkeit über den Govee-Account von hier bis 254 statt in Prozent                          |
| `accountOldColor: true`                                                   | Die erste Hardware-Generation nimmt Farbe über den Govee-Account als `color`/`colorTem` statt `colorwc`                                              |
| `brokenLanFrames: true`                                                   | Die Lampe ignoriert Rahmen (`ptReal`) über LAN, einzelne Segmente gehen über den Govee-Account, Szenen und Musik über die API (H60A6)                |
| `projector: true`                                                         | Laser-und-Aurora-Projektor: die Statusmeldung füllt `laser` und `aurora`, ein Befehl schickt den ganzen Satz zurück (H7073)                          |
| `brokenBrokerCommands: true`                                              | Das Modell führt Lichtbefehle über den Govee-Account nicht aus — sie gehen über LAN, sonst über die API (heute trägt es kein Eintrag)                |

Wenn dein Gerät einen Quirk braucht der hier fehlt: erst Issue mit Diagnostics-JSON aufmachen — wir entscheiden gemeinsam ob es ein neues Feld im Schema rechtfertigt oder im bestehenden Vokabular abgebildet werden kann. Schema-Erweiterungen kommen mit dem Code-Pfad der sie auswertet zusammen rein.

If your device needs a quirk that's missing here: open an issue with the diagnostics JSON first — we'll decide together whether it justifies a new schema field or fits the existing vocabulary. Schema extensions ship together with the code path that consumes them.

---

## Bug reports

Nimm die [Fehler-Vorlage](https://github.com/krobipd/ioBroker.govee-smart/issues/new?template=bug_report.yml) — sie fragt genau das ab, was wir brauchen. Betrifft es ein bestimmtes Gerät, ist die [Geräte-Vorlage](https://github.com/krobipd/ioBroker.govee-smart/issues/new?template=device-support.yml) mit dem Diagnose-Export der richtige Weg.

Use the [bug report form](https://github.com/krobipd/ioBroker.govee-smart/issues/new?template=bug_report.yml) — it asks for exactly what we need. If a specific device is affected, the [device form](https://github.com/krobipd/ioBroker.govee-smart/issues/new?template=device-support.yml) with the diagnostics export is the right path.

---

## Code contributions

PRs gegen `main` sind willkommen. Vor dem PR:

PRs against `main` are welcome. Before opening:

```bash
npm run build
npm test
npm run lint
npm run validate-devices
```

Alle vier müssen grün sein. Tests sind Pflicht für jeden neuen Code-Pfad.

All four must pass. Tests are required for every new code path.

---

## Wiki

User-Doku im [Wiki](https://github.com/krobipd/ioBroker.govee-smart/wiki) ist bilingual (DE + EN). Die Geräte-Seite wird via `npm run gen-wiki` aus `devices.json` generiert — manuelle Edits an `Geraete.md` / `Devices.md` werden überschrieben. **Alle anderen Wiki-Seiten** (Setup, Behavior, Sensors-and-Appliances, Sidebar, Footer …) werden von Hand gepflegt und nicht automatisch regeneriert.

User-facing docs in the [Wiki](https://github.com/krobipd/ioBroker.govee-smart/wiki) are bilingual. The devices page is generated via `npm run gen-wiki` from `devices.json` — manual edits to `Geraete.md` / `Devices.md` get overwritten. **Every other wiki page** (Setup, Behavior, Sensors-and-Appliances, Sidebar, Footer …) is hand-maintained and not regenerated by the script.
