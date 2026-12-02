# Datenschutzhinweis und Löschfrist der Weldall-Demo

Stand: Dezember 2026.

## Worum es geht

Die Demo zeigt Weldall mit den Systemen einer erfundenen Firma (Brakenstedt Antriebstechnik GmbH). Für Kundendemos gibt es zusätzlich eine erfundene Zahnarztpraxis, die nur freigeschaltete Konten sehen. Alle Firmen, Personen, Patienten, Termine, Verträge, Tickets, Wiki-Seiten und E-Mails darin sind erfunden; Ähnlichkeiten mit echten Firmen oder Personen sind nicht beabsichtigt. Die Demo ist nur lesend. Was Sie im Chat des Weldall-Clients schreiben, bleibt in Ihrem Client und bei dem Modellanbieter, den Ihr Client nutzt; die Demo erhält nur die Abfragen, die der Agent an ihre Schnittstellen schickt. Eine Ausnahme ist die mobile App: Für die freigeschalteten Konten (Gruppe `model-demo`) gibt es ein Modell-Relay, siehe unten.

Verantwortlich: Seibert Group GmbH, Luisenstraße 37-39, 65185 Wiesbaden. Kontakt Datenschutz: datenschutz@seibert.group, Datenschutzbeauftragter: dsb@seibert.group.

## Was die Demo über Sie speichert

Die Anmeldung läuft über Ihr Konto beim Seibert Customer Login (customer.seibert.group) der Seibert Group GmbH; dafür gelten die [Nutzungsbedingungen und Datenschutzhinweise des Kundenportals](https://go.seibert.group/recht/sg/kundenportal). Nach der Anmeldung speichert der Weldall-Server der Demo in seiner Datenbank:

| Daten | Zweck |
|---|---|
| Name, E-Mail-Adresse, Bestätigungsstatus der E-Mail, Profilbild-Adresse (falls vom Anbieter geliefert), Zeitpunkt der ersten und letzten Änderung | Benutzerkonto |
| Kennung beim Anmeldeanbieter (Issuer, Subject) | Zuordnung der Anmeldung |
| Sitzungen mit Ablaufzeit, IP-Adresse und Browser-Kennung (User-Agent) | Angemeldet bleiben |
| Audit-Ereignisse: Zeitpunkt, Art (z. B. Anmeldung, Token-Ausgabe für eine Schnittstelle), Ihre Benutzer-ID und E-Mail-Adresse, Client-Kennung, Ergebnis, technische Zusatzangaben | Nachvollziehbarkeit und Missbrauchserkennung |
| Abrufe von Skills: welcher Skill, Ihre Benutzer-ID und Ihr Name, Zeitpunkt | Nutzungsstatistik der Skills |

Tokens des Anmeldeanbieters speichert die Demo nicht. Für vom Betreiber eingetragene Prüf- und Testkonten gibt es zusätzlich eine Anmeldung mit Passwort über einen eigenen Anmeldedienst (weldall-demo-login.public.seibert.diy, Dex). Er hält seine Sitzungsdaten nur im Arbeitsspeicher; sie gehen bei einem Neustart verloren.

Die Demo-Schnittstellen (Verträge, CRM, Tickets, Wiki, Postfach, Praxis) speichern keine Abfragen und schreiben keine Zugriffsprotokolle. Kurzlebig gespeichert werden:

- ein Hashwert jedes Sicherheitsnachweises (DPoP-Proof) bis zu dessen Ablauf, gegen Wiederverwendung (Minuten);
- beim Prüfen der Gruppenzugehörigkeit Ihre E-Mail-Adresse für 5 Minuten, unter einem Hashwert der Adresse.

Modell-Relay für die mobile App: Nur Konten der Gruppe `model-demo` erhalten einen App-Schlüssel; ihre E-Mail-Adressen trägt der Betreiber in der Konfiguration des Deployments ein. Der App-Schlüssel gilt 24 Stunden und wird nur als Hashwert gespeichert, zugeordnet zu Ihrer Benutzer-ID. Chat-Eingaben, Anhänge (Bilder) und Diktat-Aufnahmen schickt die App über das Relay (weldall-demo-llm.public.seibert.diy) an den eigenen Modellserver der Seibert Group (vllm.seibert.tools); das Relay speichert sie nicht. Es führt je Konto einen Tageszähler der Anfragen (48 Stunden) und einen Minutenzähler (2 Minuten) sowie einen Tageszähler für die gesamte Demo, um die Nutzung zu begrenzen. Pro Modellanfrage schreibt es mindestens eine Protokollzeile mit einem gekürzten Hashwert der Benutzer-ID (die ersten 8 Hexzeichen des SHA-256), Status, Dauer, Token-Zahlen (soweit das Modell sie meldet) und der Angabe, ob ein Limit erreicht wurde, nie Inhalte, Schlüssel oder E-Mail-Adresse.

Meldungen aus der mobilen App ("Problem melden"): Wenn Sie eine Antwort melden, schickt die App den gewählten Grund, Ihre optionalen eigenen Worte, die gemeldete Antwort, Ihre Frage davor, Modell, App-Version und die Adresse des Weldall-Servers an das Relay. Das Relay leitet das zusammen mit Ihrer E-Mail-Adresse als Nachricht über Telegram (Telegram Messenger, Verarbeitung auch außerhalb der EU) an den Betreiber der Demo weiter und speichert selbst nur einen Tageszähler der Meldungen je Konto (48 Stunden). Die Nachricht bleibt im Telegram-Chat des Betreibers, bis er sie löscht. Sonst geht nichts aus dem Chat mit.

Jede bestätigte Identität erhält Lesezugriff auf die Firmen-Demodaten (Gruppe `demo-readers`), nie Verwaltungsrechte. Lesezugriff auf die Zahnarztpraxis (Gruppe `praxis-demo`) erhalten nur die Konten, die der Betreiber einträgt; ihre E-Mail-Adressen stehen dafür in der Konfiguration des Deployments.

Bei jedem Aufruf wird Ihre IP-Adresse technisch bedingt verarbeitet. Für Betrieb und Sicherheit schreiben die Hosting-Plattform und der Weldall-Server Protokolle; der Weldall-Server maskiert darin E-Mail-Adressen. Die Demo läuft auf der von der Seibert Group verwalteten Hosting-Plattform, die Server stellt die Hetzner Online GmbH, Gunzenhausen. Verarbeitungsort: Deutschland (EU).

## Löschfrist

- Benutzerkonten, Sitzungen, Audit-Ereignisse und Skill-Abrufe: bis Sie die Löschung verlangen oder wir die Demo zurücksetzen. Weldall löscht diese Daten nicht von selbst.
- Protokolle: so lange, wie es für Betrieb und Sicherheit erforderlich ist.
- Sicherheitsnachweise und Gruppenabfrage: automatisch nach Ablauf (Minuten).
- Modell-Relay: App-Schlüssel 24 Stunden, Tageszähler 48 Stunden, Minutenzähler 2 Minuten, jeweils automatisch nach Ablauf. Chat-Eingaben, Anhänge und Aufnahmen speichert das Relay nicht. Die Protokollzeilen folgen der Frist für Protokolle. Meldungen: im Telegram-Chat des Betreibers, bis er sie löscht.
- Ein vollständiger Reset der Demo löscht alle gespeicherten Daten.

Sie können jederzeit Auskunft und Löschung Ihres Kontos verlangen: datenschutz@seibert.group. Ihre Rechte nach der DSGVO (Auskunft, Berichtigung, Löschung, Einschränkung, Widerspruch, Beschwerde bei einer Aufsichtsbehörde) bleiben unberührt. Rechtsgrundlagen: Art. 6 Abs. 1 lit. b DSGVO für Konto und Anmeldung, Art. 6 Abs. 1 lit. f DSGVO für Audit-Ereignisse, Skill-Abrufe, Protokolle, die Begrenzung der Nutzung des Modell-Relays und die Bearbeitung von Meldungen; unser berechtigtes Interesse ist ein sicherer und stabiler Betrieb.
