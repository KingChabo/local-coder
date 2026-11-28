# Local Coder – Kurzanleitung

Dein eigener Code-Editor mit KI, ähnlich wie Cursor. **Alles läuft auf deinem PC, ohne Cloud und ohne Kosten.**

## Starten

- Im App-Menü (rofi, SUPER+SPACE): **Local Coder**
- Oder im Terminal: `local-coder` (oder `local-coder ~/mein-spiel`, dann öffnet sich gleich dieses Projekt)

Ollama muss laufen. Falls nicht: `sudo systemctl start ollama`.

Klappt der Start aus dem Menü nicht, zeigt der Desktop eine Meldung mit dem Grund. Alle Meldungen stehen auch in `~/.cache/local-coder/launcher.log`.

## Die Modelle

| Aufgabe | Modell | Tempo auf deinem PC |
|---|---|---|
| Chat und Agent | `local-coder-reap` (Qwen3-Coder, 25B, davon 3B aktiv) | 18 tok/s bei kurzem Gedächtnis, 6–10 tok/s bei langem |
| Autovervollständigung | `qwen2.5-coder:1.5b` | erstes Zeichen nach ca. 40 ms |
| Projekt-Suche (Index) | `nomic-embed-text` | |

Fehlt ein Modell (etwa nach einer Neuinstallation): `./setup-models.sh` im Ordner `~/local-coder` ausführen.

## So arbeitest du damit

1. **Projekt öffnen:** „Open Folder“ wählen oder ein zuletzt benutztes Projekt anklicken.
2. **Index bauen:** Links auf die Lupe, dann **Build index**. Danach findet die KI auch in großen Projekten wie einem großen Godot-Spiel den passenden Code. Bei einem großen Godot-Spiel dauert das ein paar Minuten, und du musst es nur einmal machen. Später werden nur geänderte Dateien neu eingelesen.
3. **Rechts im KI-Chat:**
   - **Agent**: Die KI liest Dateien, sucht im Projekt, ändert Code und führt Befehle aus.
   - **Ask**: Die KI beantwortet nur Fragen und ändert nichts.
   - Mit `@` hängst du Dateien an. Die offene Datei und deine Markierung schickt der Chat automatisch mit.
4. **Zuschauen:** Während die KI schreibt, siehst du:
   - unten in der Statuszeile „✦ AI is editing `datei`“
   - die Datei im Baum leuchtet und trägt ein **AI**-Schild
   - der Code läuft Zeile für Zeile in den Editor: **neue Zeilen grün**, **entfernte Zeilen rot**
   - unten im Reiter **AI Activity** steht jeder Schritt („read …“, „searched …“, „wrote 12 lines in …“)
5. **Annehmen oder ablehnen:**
   - pro Datei oben im Editor: **Accept file** / **Reject file**
   - pro Änderung: die kleinen **Accept** / **Reject** über jedem Block
   - alles auf einmal: im Chat **Accept all** / **Reject all**
   - **Restore checkpoint** unter einer KI-Antwort setzt alles auf den Stand vor diesem Schritt zurück
6. **Befehle:** Will die KI etwas ausführen (zum Beispiel Tests), erscheint eine Karte mit dem Befehl. Er läuft erst, wenn du auf **Run** klickst. **Skip** lehnt ab.
7. **Autovervollständigung:** Beim Tippen erscheint grauer Text. **Tab** übernimmt ihn. An- und ausschalten kannst du sie unten in der Statuszeile („✦ Autocomplete“).

## Tastenkürzel

| Taste | Funktion |
|---|---|
| Strg+P | Datei schnell öffnen |
| Strg+L | in den KI-Chat springen |
| Strg+I | die KI nach der Markierung fragen |
| Strg+S | speichern |
| Strg+B | Seitenleiste ein/aus |
| Strg+` | Terminal ein/aus |

Links gibt es außerdem den **Git**-Bereich: Änderungen ansehen, stagen und committen.

## Einstellungen (Zahnrad unten links)

- Modelle für Chat und Autovervollständigung, Threads (6 ist am schnellsten), Kontextgröße, Temperatur
- **Backend**: `ollama` (Standard, stabil) oder `llamacpp`
- Grüne und rote Punkte zeigen, ob alle Modelle bereit sind. Bei Rot steht dort der Grund.

## Ehrlich: Was geht, was nicht

- Die KI ist ein **lokales** Modell. Für typische Aufgaben in Godot und Python ist es gut, an Claude kommt es aber nicht heran. Gib ihr kleine, klare Aufträge und prüfe die grünen und roten Änderungen, bevor du sie annimmst.
- Lange Prompts brauchen am Anfang einige Sekunden: Die CPU liest etwa 95 Token pro Sekunde ein.
- **Training:** haben wir bewusst noch nicht gemacht. Das Modell selbst kann man auf deinem PC nicht trainieren. Klüger wird es über den Projekt-Index und gute Anweisungen. Ein späteres Feintuning (LoRA) ginge nur mit einer gemieteten Cloud-GPU. Das kostet Geld, und du wirst vorher gefragt.
- **Schneller über die Grafikeinheit (Vulkan):** Das geht bis etwa 20 tok/s, aber nur mit kleinem Kontext (4k). Danach reicht der GPU-Speicher nicht mehr (Grenze 16 GB). Deshalb ist es nicht eingeschaltet.

## Für Bastler

- Projektordner: `~/local-coder`. Aufbau und Schnittstellen stehen in `ARCHITECTURE.md`.
- Tests: `npm test` (Unit-Tests), `node scripts/e2e.js` (ganze App unsichtbar testen)
- Geschwindigkeit messen: `node scripts/bench.js`
- Qualität messen: `python3 eval/eval.py --model local-coder-reap`

## Programme starten (▶ Run) – neu in v0.3

- Oben rechts neben „Editor / Home“ ist der Knopf **▶ Run**. Er erkennt selbst, was dein Projekt ist, und startet es:
  Godot-Spiel, `npm start`/`npm run dev`, `cargo run`, `go run .`, CMake/Make, Maven/Gradle, `dotnet run`,
  Python (`main.py`, nutzt `.venv` falls vorhanden), Webseite (`index.html` → lokaler Server + Browser) oder eine einzelne Datei.
- **F5** = starten, **Shift+F5** = stoppen. Die Ausgabe erscheint unten als eigener Terminal-Tab „▶ …“ – dort kannst du auch tippen (z. B. bei `input()`).
- Pfeil neben Run: alle gefundenen Startmöglichkeiten, „Run current file“ (nur die offene Datei), „Edit run command…“ (eigenen Befehl speichern, liegt in `.localcoder/run.json`).
- Wenn die KI fertig ist und das Projekt startbar ist, steht unter ihrer Antwort **▶ Run it**.
- Sprachen: Syntax-Farben für alle Sprachen, die Monaco kennt (unten rechts in der Statusleiste umschaltbar). Fehlerprüfung (Problems-Tab) für GDScript, Python, JS, TS, C/C++, Rust, Go, Java, Bash, Perl, JSON – und Ruby/PHP/Lua, sobald installiert.
- Fehlt ein Werkzeug (z. B. Ruby), ist der Eintrag grau und zeigt den Installationsbefehl. Local Coder installiert nie selbst etwas.

## Einrichtungs-Check (neu in v0.5)

- Beim **ersten Start** prüft Local Coder, ob alles da ist: Ollama läuft, die drei Modelle sind da, Godot 4 ist gefunden, ripgrep, git, Python, Sicherheits-Sandbox, freier Speicher.
- Fehlt etwas Wichtiges, öffnet sich ein Fenster. Jede Zeile hat einen grünen, orangen oder roten Punkt. Bei Problemen steht darunter **ein Befehl zum Kopieren**, den du selbst im Terminal ausführst.
- Local Coder installiert **nie** selbst etwas.
- Später findest du den Check auf der **Home**-Seite, in den Einstellungen („Full setup check“) und mit Strg+K → „Setup check“.

## Live-Ansicht

- Oben **Editor | Live | Home** → **Live**: du siehst jede Zeile, während die KI sie schreibt (Cursor tippt mit, neue Zeilen grün, gelöschte rot).
- Sie folgt der KI automatisch von Datei zu Datei. Oben die Dateien als Chips zum Anklicken, rechts Plan, was die KI sagt, und jeder Schritt.
- „Pause follow“ hält das Mitscrollen an. „Open when the AI writes“ schaltet von selbst auf Live, sobald die KI schreibt.
- **Replay** (neu): Nach einer fertigen Aufgabe tippt die Live-Ansicht alle Datei-Änderungen noch einmal vor. Daneben stellst du das Tempo ein (0,5× bis 10×). Noch einmal klicken stoppt das Replay.
- **Zeitleiste** (neu): Unter den Datei-Chips steht jeder Schritt der Aufgabe: Helfer, Datei-Änderungen, Befehle, Prüfungen. Klickst du auf eine Datei-Änderung, siehst du genau diese Änderung (vorher rot, nachher grün).
- Auch bei Dateien mit über 1000 Zeilen läuft das Tippen flüssig.

## Team-Modus (neu, Standard: an)

- Die KI arbeitet als kleines Team, **immer nur eine KI gleichzeitig** (kein zusätzlicher Speicher):
  1. **Planer** teilt die Aufgabe in 1–5 Schritte.
  2. Für jeden Schritt ein **Helfer mit frischem, kurzem Gedächtnis** – dadurch bleibt das Modell auf deinem PC schnell.
  3. Ein **Prüfer** sieht nur die Änderungen und meldet echte Fehler; ein Helfer behebt sie einmal.
- Im Chat siehst du die Helfer und am Ende eine Karte mit Zeit, Tempo und Gedächtnisgröße.
- Abschalten: Einstellungen → „Team mode“.

### Neu in v0.5: schneller und gründlicher

- **Gemeinsamer Anfang:** Planer und alle Helfer bekommen genau denselben Anfangstext. Ollama muss ihn deshalb nur einmal lesen, nicht für jeden Helfer neu.
- **Adaptiv** (Einstellung „Adaptive team“, Standard: an):
  - Eine kleine Aufgabe (eine Datei genannt, kurzer Auftrag) geht **ohne Planer** direkt an einen Helfer.
  - Der **Prüfer fällt weg**, wenn die Änderung winzig ist oder die Tests schon bestanden sind. Aber nur, wenn **jede Datei, die du im Auftrag nennst, auch geändert wurde**. Sonst schaut der Prüfer nach, und ein Helfer ergänzt, was fehlt.
  - Bei Aufgaben über mehrere Dateien bleibt das volle Team.
- **Erst testen, dann prüfen** (Einstellung „Test before review“, Standard: an): Bevor der Prüfer schaut, laufen die Fehlerprüfung und die Tests des Projekts, zum Beispiel pytest, `npm test`, `node --test`, `cargo test`, `go test` oder Godot unsichtbar für 30 Frames. Prüfer und Reparatur-Helfer bekommen die **echte Ausgabe**. Schlagen Tests fehl, wird immer einmal repariert und danach noch einmal getestet. Das Ergebnis steht am Ende im Chat („Checks: pytest passed“).

- **Kein Im-Kreis-Drehen mehr:** Prüft ein Helfer nur immer wieder dasselbe, ohne etwas zu ändern, wird er nach dem dritten Mal beendet. Ist sein Schritt schon erledigt, sagt er das in einem Satz.
- **Ganze Programme statt Gerüste:** Die KI soll immer den vollständigen Code schreiben, nie Platzhalter wie `pass` oder „Logik hier“. Schreibt sie trotzdem nur ein Gerüst, bekommt sie sofort den Auftrag, die Datei vollständig neu zu schreiben. Eine Datei darf beliebig lang sein; sehr lange Dateien schreibt die KI in mehreren Teilen nacheinander.
- **Plan einklappen:** Klick auf „Plan“ oben im Chat. Dann siehst du nur den Schritt, der gerade läuft, und den Fortschrittsbalken. Noch ein Klick zeigt wieder alle Schritte. Die App merkt sich das.
- **Wie lange dauert eine Antwort?** Auf diesem PC (nur Prozessor) erscheint das erste Wort nach etwa 0,4–3 Sekunden. Eine normale Antwort mit 100–150 Wörtern ist nach etwa 11–14 Sekunden fertig. Eine Team-Aufgabe über 2–3 Dateien dauert etwa 3–7 Minuten.

## Godot-Prüfungen (neu in v0.5)

Sofort nach jeder KI-Änderung an einer `.gd`-Datei, ohne Godot zu starten:
- **Eingaben**, die es nicht gibt, etwa `Input.is_action_pressed("jump")`, obwohl „jump“ nicht in der Eingabe-Liste steht. Erlaubt sind die eingebauten `ui_…`-Aktionen und Aktionen, die der Code selbst anlegt.
- **`$Knoten`-Pfade**, die es in der Szene nicht gibt, zum Beispiel `$Grid`.
- **Godot-3-Schreibweise**, zum Beispiel `onready var`, `yield(`, `KinematicBody2D` oder `.instance()`.
- **GDScript in einer `.py`-Datei.**

Die KI bekommt diese Fehler sofort zurück und repariert sie selbst. Du siehst sie auch im Problems-Tab (Quelle „gdlint“). Am Ende läuft wie bisher Godot unsichtbar für 30 Frames.

## Neu am 2026-11-28

- **Internetsuche:** Die KI kann selbst im Internet suchen (DuckDuckGo, kostenlos, ohne Konto) und Webseiten lesen, z. B. die Godot-Doku. Dabei verlassen nur die Suchwörter bzw. die Adresse deinen PC. Jede Suche erscheint in den Schritten und im Chat-Protokoll. Abschalten: Einstellungen → „Internet search“. Adressen aus deinem Heimnetz (Pi, localhost) darf sie nicht abrufen. Wenn DuckDuckGo automatische Suchen gerade ablehnt, versucht die App nicht, das zu umgehen; die KI liest dann die Doku-Seite direkt.
- **„Thinking“:** Im Build-Modus werden die Zwischentexte der Helfer und alle Schrittzeilen in eine eingeklappte Zeile „Thinking · N steps“ gepackt. Ein Klick klappt sie auf, und die App merkt sich das. Fehler, Rückfragen und das Ergebnis bleiben immer sichtbar.
- **Chat-Protokoll:** Jede Aufgabe wird im Projekt unter `.local-coder/chat-<Datum>.md` gespeichert (Einstellung `saveChatLog`).
- **Godot im Unterordner + Hauptszene:** Godot-Projekte in einem Unterordner werden jetzt geprüft. Ein fehlendes oder falsches `run/main_scene` ist ein Fehler, den die KI beheben muss.
- **Bessere Ergebnisse / Design-Wissen:** Passend zur Aufgabe bekommt die KI kurzes Fachwissen mit: Design-Regeln für Webseiten und Oberflächen (Abstände, Farben, Kontrast, Zustände, Mobil), eine Spiele-Checkliste (Start, Pause, Game Over, Neustart, Punkte, steigende Schwierigkeit, Effekte), Godot-4-Dateiregeln und Python-Regeln. Neue Prüfungen: kaputte Godot-Szenen (`.tscn`: altes Format, falsche `ExtResource`, fehlende Eltern-Knoten oder Dateien), ein `project.godot` im Godot-3-Format und HTML-Seiten, die auf nicht vorhandene Skripte, Stylesheets oder Bilder verweisen.
- **Die KI testet Webseiten selbst (`check_page`):** Sie öffnet ihre HTML-Seite unsichtbar in der App, drückt Tasten wie ein Spieler und liest, was man sieht: sichtbarer Text, JavaScript-Fehler, ob sich etwas bewegt. Am Ende jeder Team-Aufgabe passiert das automatisch. Ein Spiel, das sofort „Game Over“ zeigt, oder ein JS-Fehler wird zum Fehler, den der Fixer beheben muss. Die Seite darf dabei nicht in dein Heimnetz.
- **Team-Modus schneller:** Ein Helfer darf keine neuen Dateien anlegen, die erst ein späterer Schritt im Plan anlegen soll. Vorher hat Helfer 1 alles geschrieben, und Helfer 2–5 haben es mehrere Minuten lang noch einmal gemacht.
