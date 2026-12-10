# Plan: Freigabe für Gruppenwechsel (Approval Board) – Backend

Gegenstück: `THW-Ticket-App-PWA/docs/plans/group-transfer-approval.md` (UI).
Status: umgesetzt (Backend) · Stand: 10.12.2026

## Ziel

Keine Gruppe soll einer anderen Gruppe ungeprüft Tickets zuschieben können.
Ein Gruppenwechsel in eine **fremde Gruppe** verschiebt das Ticket nicht sofort. Er erzeugt eine **Übertragungsanfrage**.
Die Zielgruppe genehmigt oder lehnt mit Begründung ab.
Die Regel wird **im Backend** durchgesetzt, damit niemand sie über die API oder die trudesk-Weboberfläche umgehen kann.

## Entscheidungen

| Thema | Entscheidung |
|---|---|
| Fremde Gruppe | Jede Gruppe, in deren `members` der Nutzer **nicht** steht. Sichtbarkeit über Team→Department zählt nicht. |
| Auslöser | Nur Gruppenwechsel bestehender Tickets |
| Ticket erstellen | Nicht-Admins dürfen **nur in eigenen Gruppen** (Mitgliedschaft) und in ihrer eigenen privaten Gruppe erstellen. Fremde Gruppe → 403, keine Anfrage. |
| Ausnahme | Admins verschieben und erstellen weiterhin direkt, ohne Anfrage |
| Approver | Agents/Admins, die **Mitglied der Zielgruppe** sind. Hat die Zielgruppe keinen solchen Mitglied, entscheiden alle Admins. |
| Begründung | **Pflicht** beim Stellen der Anfrage und beim Ablehnen |
| Schwebezustand | Das Ticket bleibt in der Quellgruppe und ist normal bearbeitbar. Pro Ticket ist **höchstens eine** offene Anfrage erlaubt. |
| Genehmigen | Gruppe wird gewechselt. Der Approver kann **optional einen neuen Bearbeiter** wählen, der Zugriff auf die Zielgruppe haben muss. Ohne Auswahl wird der Assignee geleert, wenn er die Zielgruppe nicht sehen kann. |
| Bei Genehmigung | Verlaufseintrag im Ticket. Benachrichtigt werden der Anfragende und, falls gesetzt, der neue Bearbeiter. |
| Bei Ablehnung | **Interne Notiz** im Ticket mit der Begründung (nur Agents/Admins sehen sie) und eine Benachrichtigung an den **Anfragenden**, die die Begründung enthält |
| Zurückziehen | Der Anfragende kann seine offene Anfrage zurückziehen (`withdrawn`). Die Zielgruppe wird nicht benachrichtigt. |
| Ticket geschlossen | Eine offene Anfrage wird automatisch `withdrawn`, mit Verlaufseintrag |
| Erneut anfragen | Nach einer Ablehnung ist das ohne Sperre erlaubt, mit neuer Begründung. Die Zielgruppe sieht frühere Ablehnungen in der Anfrage. |
| Keine Reaktion | Kein Automatismus. Nach **14 Tagen** wird die Zielgruppe (Approver) erinnert, danach alle 14 Tage erneut. |
| UI | Das Approval Board gibt es nur in der PWA. trudesk-Web erzwingt nur die Regel (siehe unten). |

## Betroffene Stellen (Ist-Zustand)

- `src/controllers/api/ticketUpdateHelper.js` → `applyTicketUpdate`: die zentrale Stelle für Gruppenwechsel. Heute wird nur auf *Sichtbarkeit* geprüft, danach wird direkt verschoben.
  - aufgerufen von `src/controllers/api/v2/tickets.js` (`update`, ca. Z. 298) und `src/controllers/api/v1/tickets.js` (ca. Z. 756)
- `src/socketio/ticketSocket.js` (ca. Z. 253): `ticket.setTicketGroup(...)`. Das ist der Gruppenwechsel der trudesk-Weboberfläche und **umgeht heute `applyTicketUpdate`**.
- `src/controllers/api/v2/tickets.js` `batchUpdate`: prüfen, ob `group` dort gesetzt werden kann. Falls ja, gleiches Gate.
- Create-Gate: `v2/tickets.js` `create` (ca. Z. 87–93, `resolveVisibleGroups`) und `v1/tickets.js` (ca. Z. 423)
- `src/helpers/visibleGroups.js`: `resolveVisibleGroups`, `assertUsersCanAccessGroup`
- `src/models/group.js` (`members`, `private`), `src/models/ticket.js` (`setTicketGroup`, History)
- `src/emitter/events.js` + `src/models/notification.js`: Benachrichtigungen und Socket-Broadcast

## Umsetzung

### 1. Modell `src/models/groupTransferRequest.js` ✅

```js
{
  ticket:        { type: ObjectId, ref: 'tickets', required: true, index: true },
  fromGroup:     { type: ObjectId, ref: 'groups', required: true },
  toGroup:       { type: ObjectId, ref: 'groups', required: true, index: true },
  requestedBy:   { type: ObjectId, ref: 'accounts', required: true, index: true },
  reason:        { type: String, required: true },            // sanitizeHtml, trim, nicht leer
  status:        { type: String, enum: ['pending', 'approved', 'denied', 'withdrawn'], default: 'pending', index: true },
  decidedBy:     { type: ObjectId, ref: 'accounts' },
  decidedAt:     Date,
  decisionComment: String,                                   // Pflicht bei denied
  newAssignee:   { type: ObjectId, ref: 'accounts' },
  lastRemindedAt: Date
}, { timestamps: true }
```

- Partieller Unique-Index `{ ticket: 1 }` mit `partialFilterExpression: { status: 'pending' }`, damit es pro Ticket nur eine offene Anfrage gibt.
- In `src/models/index.js` registrieren.
- Helper: `isMemberOfGroup(userId, groupId)` und `getApproversForGroup(groupId)` (Agent/Admin-Mitglieder, als Fallback alle Admins), zum Beispiel in `src/helpers/groupTransfer.js`.

### 2. Gate in `applyTicketUpdate` ✅

Bei `reqTicket.group`, wenn sich die Gruppe ändert:

1. Bestehende Sichtbarkeitsprüfung bleibt (403).
2. `user.role.isAdmin` **oder** Mitglied der Zielgruppe → wie bisher direkt verschieben.
3. Sonst:
   - `reqTicket.groupTransferReason` fehlt oder ist leer → `400 'Begründung für Gruppenwechsel erforderlich'`
   - Es gibt schon eine offene Anfrage für das Ticket → `409`
   - Andernfalls `GroupTransferRequest` anlegen, die Gruppe **nicht** ändern und alle anderen Felder des Payloads normal anwenden.
   - Die Anfrage zurückgeben (z. B. über den Rückgabewert `{ transferRequest }`), damit der Controller antworten kann.
4. Den Controller anpassen (v1 und v2). Bei angelegter Anfrage: `202 Accepted` mit `{ success: true, ticket, transferRequest }`.

Event `ticket:transfer:requested` → Notification + Socket an die Approver.

### 3. trudesk-Web (Socket-Pfad) ✅

`ticketSocket.js` Gruppenwechsel: Wenn nicht Admin und kein Mitglied der Zielgruppe → **nicht verschieben**. Stattdessen eine Fehlermeldung an den Client senden: „Wechsel in eine fremde Gruppe nur über die THW Ticket App mit Begründung.“ (Dort gibt es kein Begründungsfeld, deshalb keine Anfrage.)

### 4. Create-Gate verschärfen ✅

Bei v1 und v2 `create`, für Nicht-Admins: Die Zielgruppe muss eine Gruppe sein, in der der Nutzer Mitglied ist, oder seine eigene private Gruppe. Sonst `403 'Tickets können nur in eigenen Gruppen erstellt werden'`.
Das gilt auch für Agents, obwohl sie heute alle Gruppen ihres Departments sehen. `GET groups` für das Create-Formular bleibt unverändert, weil die PWA selbst filtert. Alternativ kommt ein Query-Parameter `?createable=true` dazu (bevorzugt).

### 5. API v2 (`src/controllers/api/v2/groupTransfers.js` + Routes) ✅

| Methode | Route | Zweck |
|---|---|---|
| GET | `/api/v2/transfer-requests?box=incoming\|outgoing&status=pending\|approved\|denied&page&limit` | incoming = Anfragen, über die ich entscheiden darf; outgoing = meine eigenen Anfragen |
| GET | `/api/v2/transfer-requests/count` | Anzahl offener eingehender Anfragen (Badge) |
| GET | `/api/v2/tickets/:uid/transfer-request` | offene Anfrage des Tickets (oder 404) |
| POST | `/api/v2/transfer-requests/:id/approve` | Body `{ assigneeId? }` |
| POST | `/api/v2/transfer-requests/:id/deny` | Body `{ comment }` (Pflicht) |
| POST | `/api/v2/transfer-requests/:id/withdraw` | nur `requestedBy`, nur bei `pending` |

Listen und Einzelabruf liefern zusätzlich `previousDenials` mit. Das sind frühere abgelehnte Anfragen desselben Tickets an dieselbe Zielgruppe (Begründung, Entscheider, Datum).

Alle Routen mit `apiv2Auth`. Bei approve/deny wird geprüft, ob der Aufrufer Approver der `toGroup` ist (sonst 403) und ob `status === 'pending'` gilt (sonst 409).

**Approve** (atomar über `findOneAndUpdate` mit `status: 'pending'`, damit es keine Doppelentscheidung gibt):
- `ticket.setTicketGroup(decidedBy, toGroup)`. Das erzeugt den History-Eintrag. Zusätzlich gibt es einen Eintrag „Übertragung von X genehmigt (Anfrage von Y)“.
- Mit `assigneeId`: `assertUsersCanAccessGroup([assigneeId], toGroup)`, dann setzen. Ohne: Den bisherigen Assignee leeren, wenn er die Zielgruppe nicht sehen kann. Dasselbe für additional assignees.
- Events: `ticket:updated`, `ticket:transfer:approved` → Notification an den Anfragenden und an den neuen Bearbeiter.

**Deny**:
- **Interne Notiz** am Ticket im Namen des Entscheiders (wie `postNote`): „Übertragung an *Zielgruppe* abgelehnt: *Begründung*“
- Event `ticket:transfer:denied` → Notification an den Anfragenden, **mit Begründung**. Der Anfragende muss kein Agent sein und sieht die Notiz sonst nicht.

**Withdraw**:
- `status = 'withdrawn'`, Verlaufseintrag „Übertragungsanfrage an *X* zurückgezogen“
- Keine Notification; per Socket wird nur das Badge der Approver aktualisiert

### 6. Erinnerung ✅

Ein täglicher Job im vorhandenen Task-Runner: Offene Anfragen mit `createdAt` älter als 14 Tage **und** (`lastRemindedAt` leer oder älter als 14 Tage) → Notification an die Approver, danach `lastRemindedAt` setzen.

### 7. Aufräumen ✅

- Wird ein Ticket gelöscht, werden seine offenen Anfragen gelöscht.
- Wechselt ein Admin die Gruppe direkt, während eine Anfrage offen ist, wird die Anfrage `withdrawn`, mit dem Verlaufseintrag „durch Admin-Änderung erledigt“.
- Wird ein Ticket geschlossen (Status mit `isResolved` o. ä., in `applyTicketUpdate`, im Socket-Statuswechsel und in `batchUpdate`), wird die offene Anfrage `withdrawn`, mit Verlaufseintrag.

### 8. Tests (Mocha, `test/`) ✅

- Mitglied verschiebt → direkt; Admin verschiebt → direkt
- Nicht-Mitglied ohne Begründung → 400; mit Begründung → 202, Gruppe unverändert, andere Felder übernommen
- Zweite Anfrage → 409
- approve durch Nicht-Approver → 403; durch Approver → Gruppe gewechselt, History vorhanden; mit ungültigem Assignee → 403
- deny ohne Kommentar → 400; mit Kommentar → interne Notiz vorhanden, **kein** öffentlicher Kommentar, Notification enthält die Begründung
- withdraw durch Fremde → 403; durch den Anfragenden → `withdrawn`, danach ist eine neue Anfrage möglich
- Ticket schließen bei offener Anfrage → `withdrawn`
- Erneute Anfrage nach Ablehnung → erlaubt, `previousDenials` ist gefüllt
- Doppel-approve → 409
- Fallback: Zielgruppe ohne Agent-Mitglied → Admin darf entscheiden
- Create in fremder Gruppe → 403 (Agent mit Department-Sicht inklusive)
- Socket-Gruppenwechsel in fremde Gruppe → nicht verschoben
- Erinnerungsjob: nach 14 Tagen genau eine Erinnerung

### 9. Doku ✅

`CHANGELOG.md` und Swagger (`/apidoc`) ergänzen.

## Reihenfolge

- [x] 1. Modell + Helper (`src/models/groupTransferRequest.js`, `src/helpers/groupTransfer.js`)
- [x] 2. Gate in `applyTicketUpdate` + Controller (202)
- [x] 3. Socket-Pfad + Create-Gate (inkl. `GET /api/v2/groups?createable=true`)
- [x] 4. Endpunkte approve/deny/withdraw/list/count (`src/controllers/api/v2/groupTransfers.js`)
- [x] 5. Notifications + Erinnerungsjob (`taskRunner.remindPendingTransfers`, täglich 07:40)
- [x] 6. Tests (`test/api/groupTransferApproval.js`), Lint, CHANGELOG, Swagger (`src/swagger-docs/groupTransfers.yaml`)
- [x] 7. Danach die PWA umsetzen (siehe Gegenstück)

## Offene Punkte

- [x] Kann `batchUpdate` die Gruppe ändern? **Nein** (nur Status, Assignee, Priorität). Kein Gate nötig; der Status-Pfad zieht offene Anfragen beim Schließen zurück.
- [x] Elasticsearch: Der Index wird über `ticket:updated` aktualisiert (`src/elasticsearch/index.js`). Approve speichert das Ticket, der Post-Save-Hook feuert das Event. Nichts zusätzlich nötig.

## Umsetzungsnotizen

- Ein **direkter** Gruppenwechsel (Admin oder Mitglied) zieht eine offene Anfrage zurück, nicht nur der Admin-Wechsel. Verlaufseintrag: „durch Admin-Änderung erledigt“ bzw. „durch direkte Gruppenänderung erledigt“.
- Die Anfrage wird erst angelegt, nachdem alle anderen Felder des Payloads fehlerfrei angewendet wurden. Ein ungültiges Feld (z. B. `dueDate`) erzeugt also keine verwaiste Anfrage.
- Zusätzlicher Endpunkt `GET /api/v2/tickets/:uid/transfer-requests`: alle Anfragen eines Tickets, damit die PWA frühere Ablehnungen schon **vor** dem Stellen einer neuen Anfrage anzeigen kann.
- Listen und Einzelabruf liefern neben `previousDenials` auch `canDecide` und `canWithdraw`, damit die PWA die Buttons nicht selbst herleiten muss.
- Notifications tragen in `data`: `ticket`, `transferRequestId` (String) und `kind` (`transfer:requested|approved|denied|reminder`), bei Ablehnung zusätzlich `comment`.
- Socket: `$trudesk:client:ticket:transfer:update` geht an die Räume von Quell- und Zielgruppe (nur Ids und Status), für Badge und Listen. trudesk-Web bekommt bei abgelehntem Wechsel `$trudesk:tickets:group:set:error` und zeigt eine Snackbar.
- Approver der Zielgruppe sehen das Ticket selbst weiterhin nur, wenn sie die Quellgruppe sehen dürfen (Jugend/Stab-Grenze bleibt). Auf dem Board stehen Nr., Betreff, Gruppen, Anfragender und Begründung.
