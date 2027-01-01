# AMT-Fernsteuerung

[![CI](https://github.com/TheTesla/amt-remote/actions/workflows/ci.yml/badge.svg)](https://github.com/TheTesla/amt-remote/actions/workflows/ci.yml)

Steuert PCs mit Intel AMT aus dem Browser, auch wenn kein Betriebssystem läuft. Zugeschnitten auf die Haswell-Generation (AMT 9.x).

- **Bildschirm:** Livebild mit Maus und Tastatur, Text tippen lassen, Vollbild, Zustimmungscode
- **Konsole:** serielle Konsole (Serial over LAN)
- **Laufwerke:** ISO- und Disketten-Images durchreichen (nur lesbar) und davon starten, oder einen Ordner als CD einbinden
- **Strom:** einschalten, ausschalten, neu starten, ins BIOS oder ins Startmenü starten
- **Plugins:** Memtest86+ laden und als Image zum Starten anbieten
- **Info:** Hardware und Ereignisprotokoll

## Starten

Das AppImage von der [Release-Seite](https://github.com/TheTesla/amt-remote/releases/latest) laden, ausführbar machen und starten. Es läuft auf jedem Linux mit x86_64 und öffnet die Oberfläche im Browser:

    chmod +x AMT-Fernsteuerung-*.AppImage
    ./AMT-Fernsteuerung-*.AppImage

Beenden mit „Programm beenden“ in der Oberfläche oder Strg+C im Terminal. `--help` zeigt alle Optionen.

## Startmenü und Funktionstasten

Alle F-Tasten gehen an den PC, auch über die Knöpfe unter dem Bild. Unter „Nächster Start“ drückt „ins Startmenü“ die gewählte Taste während des Starts so lange, bis das Menü bedient wird. Welche Taste die richtige ist, zeigt der PC beim Einschalten an: Supermicro nutzt F11, andere Hersteller F7, F8, F9, F12 oder Esc.

## Ordner als CD

Bei „CD“ → „Image wählen“ bindet „Diesen Ordner als CD einbinden“ den geöffneten Ordner ein, etwa um Treiber auf den PC zu bringen. Der PC sieht eine normale, nur lesbare CD mit langen Dateinamen; eine Zwischendatei entsteht nicht. Versteckte Dateien sind dabei, Verknüpfungen auf Ordner nicht. Jede Datei muss kleiner als 4 GB sein, möglich sind 20.000 Dateien und Ordner mit Namen bis 103 Zeichen. Gezeigt wird der Stand beim Einbinden: Für neue oder geänderte Dateien den Ordner neu einbinden. Starten kann der PC von so einer CD nicht.

## Text tippen

„Text tippen“ unter dem Bild gibt einen eingefügten Text Taste für Taste ein, zum Beispiel ein langes Passwort oder Befehle für GRUB. Das gewählte Tastaturlayout muss zu dem auf dem PC passen: Deutsch oder Englisch (USA), das BIOS und GRUB meist nutzen. Ein Tastendruck oder Klick im Bild bricht ab.

## Memtest86+

„Plugins“ → „Installieren“ lädt die neueste Version von [memtest.org](https://memtest.org/) und prüft ihre Prüfsumme. Danach steht Memtest86+ unter „Nächster Start“: Das Programm reicht das Image als CD durch und weist den PC an, davon zu starten. Das BIOS muss das unterstützen. Liest der PC das Image nicht, meldet die Oberfläche das nach 90 Sekunden. „Aktualisieren“ holt eine neuere Version. Die Images liegen in `~/.config/intlremote/plugins`.

## Selbst bauen

Das Programm ist in Rust geschrieben und braucht zum Bauen die Entwicklungsdateien von OpenSSL 3:

    cargo run --release --manifest-path rust/Cargo.toml

`packaging/appimage.sh` baut das AppImage mit eingebautem OpenSSL.

Daneben gibt es eine gleichwertige Node.js-Fassung, gegen die dieselben Tests laufen: `npm install`, dann `npm start`. `npm run demo` startet sie mit einem simulierten PC zum Ausprobieren. Beide nutzen dieselbe PC-Liste und standardmäßig Port 3650.

## Geprüft am echten PC

Supermicro X10SAE (BIOS 2.2a, Startmenü und Plugin mit BIOS 3.2), Xeon E3-1268L v3, AMT 9.1.1, mit der Rust-Fassung am 1. und 2. Januar 2027:

- **Bildschirm:** Livebild vom BIOS bis zur Anmeldung des Betriebssystems, Maus, Tastatur, Wechsel der Auflösung, weniger Farben
- **Konsole:** BIOS-Ausgabe, GRUB, Anmeldung und Arbeiten unter Linux
- **Laufwerke:** Linux vom Image gestartet, ganzes Image gelesen (36 MB in 35 s), SHA-256 stimmt
- **Ordner als CD:** in GRUB gelesen, mit langen Namen und Unterordnern, SHA-256 stimmt
- **Text tippen:** alle Sonderzeichen, deutsches Layout am Anmeldebild und US-Layout in GRUB
- **Strom:** einschalten, ausschalten, neu starten, ins BIOS-Menü und mit F11 ins Startmenü starten
- **Plugin:** Memtest86+ 9.20 startet ab BIOS 3.2 direkt vom durchgereichten Image, über „Nächster Start“ und über das Startmenü (F11, „Intel Virtual CD“)

Ab AMT 11 erscheinen die Laufwerke über USB statt IDE. Dafür antwortet das Programm anders, wenn ein Laufwerk leer ist, weil der PC es sonst laut OpenLAMT ständig zurücksetzt. Das ist nur am Simulator geprüft.

**BIOS 2.2a startet nicht vom durchgereichten Image:** Es bietet das Laufwerk gar nicht erst an. Mit BIOS 3.2 und dessen Standardwerten geht es, auch wenn die ME noch auf 9.1.1 steht.

**Startmenü:** Die Taste ist auf diesem Board F11. Das eingeblendete F7 („One Time Boot Menu“) bewirkt auch mit BIOS 3.2 nichts, weder am Bildschirm noch über die Konsole. Wird eine falsche Taste gewählt und startet stattdessen Memtest86+, bleibt es durch die wiederholten Tastendrücke stehen; dann neu starten.

**Ohne BIOS-Update** geht es über GRUB, etwa für Memtest86+ (`c` drücken; `hd0` ist nach `pata` nicht mehr erreichbar, deshalb alle Module vorher laden):

    insmod ls
    insmod iso9660
    insmod linux
    insmod boot
    insmod pata
    linux (ata1)/memtest.bin
    boot

**Linux-Konsole auf diesem Board:** Die AMT-Schnittstelle ist `ttyS4`, ihre Interrupts kommen aber nicht an. Ohne Gegenmaßnahme bleibt die Ausgabe nach 16 Zeichen stehen, und mit `console=ttyS4` als letztem Kernelparameter hängt der Start. Abhilfe ist `setserial /dev/ttyS4 irq 0` vor der Anmeldung. Für NixOS etwa so (an NixOS selbst noch nicht ausprobiert):

    systemd.services."serial-getty@ttyS4" = {
      overrideStrategy = "asDropin";
      wantedBy = [ "getty.target" ];
      serviceConfig.ExecStartPre = "${pkgs.setserial}/bin/setserial /dev/ttyS4 irq 0";
    };

## Hinweise zu AMT 9

- Solange der Bildschirm übertragen wird, die Konsole offen oder ein Image eingebunden ist, lehnt AMT das Ausschalten ab. Das Programm beendet deshalb vorher alles drei und bindet das Image danach wieder ein; ein zweites offenes Fenster muss man selbst schließen.
- Für einen Server ohne Person davor lässt sich der Zustimmungscode unter „Info“ abschalten. Danach schützt nur noch das AMT-Passwort den Bildschirm.
- Ist beim Start kein Monitor an der Intel-Grafik angeschlossen, kann das Bild schwarz bleiben.
- Antwortet AMT gar nicht mehr, hilft es, den PC 30 Sekunden ganz vom Strom zu trennen.

## Voraussetzungen am PC

- AMT ist im BIOS-Menü (MEBx, meist Strg+P beim Start) eingerichtet, ein Passwort ist gesetzt.
- Für den Bildschirm: volles vPro, die Intel-Grafik ist aktiv und ein Monitor angeschlossen.
- Erreichbare Ports: 16992 und 16994, mit TLS 16993 und 16995.

## Sicherheit

- Das Programm ist nur von diesem Rechner aus erreichbar, und nur mit dem Link, den es beim Start anzeigt oder im Browser öffnet.
- AMT-Passwörter bleiben im Arbeitsspeicher, bis die Verbindung getrennt wird. Die PC-Liste liegt in `~/.config/intlremote/hosts.json`.
- Ohne TLS lassen sich Bild und Eingaben im Netz mitlesen. AMT 9 kann mit TLS nur alte Verfahren; das Programm merkt sich deshalb das Zertifikat und warnt bei Änderungen.

## Aufbau

| Datei | Aufgabe |
|---|---|
| `src/transport.js`, `src/digest.js` | Verbindung, altes TLS, Anmeldung |
| `src/wsman.js`, `src/xml.js`, `src/device.js` | Verwaltung: Status, Strom, Zustimmung, Hardware |
| `src/redirection.js` | Öffnet die Kanäle auf Port 16994/16995 |
| `src/serial.js`, `src/drives.js`, `src/atapi.js` | Konsole und Laufwerke |
| `src/iso.js` | Ordner als CD |
| `src/server.js`, `src/store.js` | Lokaler Server und PC-Liste |
| `src/plugins.js` | Plugins laden und prüfen |
| `public/` | Oberfläche; `rfb.js` dekodiert das Bild, `layouts.js` kennt die Tastaturlayouts |
| `packaging/` | AppImage und Lizenztexte |
| `sim/` | Nachgebauter AMT-PC für Tests und Vorführung |

Die Module in `rust/src/` heißen wie ihre Gegenstücke in `src/`.

## Tests und Veröffentlichung

`npm test` prüft die Node.js-Fassung, `npm run test:rust` die Rust-Fassung. Beide teilen sich die meisten Tests. Der Oberflächentest braucht Chrome (oder `CHROME_PATH`), sonst wird er übersprungen.

Jeder Push läuft durch die CI. Ein Tag wie `v0.1.0`, passend zur Version in `rust/Cargo.toml`, veröffentlicht das AppImage samt Prüfsumme.

## Lizenz

[GNU Affero General Public License, Version 3](LICENSE) (AGPL-3.0-only). Die Lizenzen der enthaltenen Bibliotheken liegen dem AppImage bei.

Protokolldetails und die Laufwerks-Kennseiten in `src/atapi.js` und `rust/src/atapi.rs` stammen aus [MeshCommander/MeshCentral](https://github.com/Ylianst/MeshCentral) (Ylian Saint-Hilaire, Intel) unter der [Apache-Lizenz 2.0](LICENSES/Apache-2.0.txt). Die Antworten leerer Laufwerke über USB folgen [OpenLAMT](https://github.com/Srv-02/OpenLAMT) (Apache-Lizenz 2.0).

Intel, Intel AMT und vPro sind Marken der Intel Corporation. Dieses Projekt steht in keiner Verbindung zu Intel.
