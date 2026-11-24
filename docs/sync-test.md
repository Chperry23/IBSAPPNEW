# Cabinet PM sync test

Two people, two tablets. One of you is **A**. The other is **B**.

Use a brand-new customer. Do not use a real site.

| | |
|---|---|
| Date | |
| Tablet A (name / who) | |
| Tablet B (name / who) | |
| App version on A | |
| App version on B | |

## How to run it

1. Both tablets are signed in and can reach the office sync server.
2. Do a whole section on A. Leave the screen you were editing so it saves. Then **Upload** once.
3. B taps **Download** once and checks every line in that section.
4. B changes the same things to the “B changes it to” value, leaves the screen, and **Uploads**.
5. A **Downloads** and checks those new values.
6. Mark **Pass** or **Fail**. If it fails, write what you saw instead.

A pass means the other tablet shows your exact words, numbers, or checks. A blank, the old value, or a second copy of the customer is a fail.

## 1. Customer

A creates the customer. B should not create it.

**A does this**

- Customers → new customer.
- Customer name: `SYNC TEST` plus today’s date.
- Alias: `SYNCTEST`
- Location: `Building Q`
- Contact info: `Ask for the control room`
- Contact person: `Pat Tester`
- Email: `sync-test@example.com`
- Phone: `555-0142`
- Address: `100 Sync Lane`
- Company name: `Sync Test Company`
- Street: `100 Sync Lane`
- City: `Houston`
- State: `TX`
- Zip: `77001`
- Country: `USA`
- Dongle ID: `DONGLE-SYNC-1`
- System username: `syncuser`
- System password: `sync-pass-1`
- Save the customer.
- Add a site note: `Main server room is Building Q.`
- Upload.

**B downloads and checks.** Every line above is on the customer, including the note.

**B changes it to**

- Phone: `555-0199`
- City: `Pasadena`
- Note text: `Main server room moved to Building R.`
- Upload.

**A downloads.** Phone, city, and the note show B’s values. There is still only one `SYNC TEST` customer.

| Check | A → B | B → A |
|---|---|---|
| Customer exists once, with the name you typed | | |
| Alias, location, contact, email, phone | | |
| Street, city, state, zip, country, company, dongle | | |
| System username and password | | |
| Site note text | | |

## 2. Session and a location

On customer `SYNC TEST`, A creates the session.

**A does this**

- New PM session. Type: PM. Site label: `Area 1`.
- Confirm the session name contains `SYNC TEST` and `Area 1`.
- Open the session.
- Set crew to `3`.
- Start the timer, wait about 15 seconds, pause it.
- Add a cabinet location named `North wall`. Description: `By the door`.
- Upload.

**B downloads.** The session is in the list. Crew is 3. The timer shows time already counted, and it is paused. Location `North wall` is there.

**B changes it to**

- Crew: `5`
- Location description: `By the north door`
- Upload.

**A downloads.** Crew is 5. Location description is B’s sentence. The session was not duplicated.

| Check | A → B | B → A |
|---|---|---|
| Session name and type | | |
| Crew count | | |
| Timer kept the seconds and stayed paused | | |
| Location name and description | | |

## 3. Cabinet

A adds one cabinet on that session, in location `North wall`.

**A does this, then leaves the cabinet screen, then uploads once.**

- Cabinet name: `SYNC CAB 1`
- Comments: `Sync comment from A`
- If it is a rack, check **Has HMI** and **Has monitor**. Leave UPS and KVM off.
- Add a 24V power supply. Line to neutral `154`. Line to ground `130`. Neutral to ground `250`. DC reading `24`. Mark it failed if the screen lets you. Comment: `PSU note A`.
- Add a distribution block. Type `24VDC`. Condition `Good`. DC reading `24.1`. Comment: `Block note A`.
- Add a diode named `Diode A`. DC reading `23`.
- Add a media converter named `MC A`. DC reading `24`.
- Add a carrier/baseplate named `PIB A`. DC reading `24`.
- Add network equipment. Name `Switch A`. Type `Switch`. Model `TEST-SW`. Ports `8`. Serial `SW-123`. Condition `Good`. Comment `Switch note A`.
- Add a controller row. Name `CTRL A`. Type `Controller`. Model `TEST-CTL`. Serial `CTL-123`. Firmware `1.2`. Status `Active`. Notes `Controller note A`.
- Add a workstation row. Name `WS A`. Model `TEST-PC`. Serial `PC-123`. Notes `PC note A`.
- Inspection: fans **Fail**, controller lights **Pass**, I/O **Pass**, network **Pass**, temperature **Pass**, clean **Pass**, filter **Pass**, ground **Fail**. Ground fail reason: `Loose lug`.
- Add a failed fan. Fan `FAN-1`. Part number `FAN-PN-1`.
- Upload.

**B downloads and opens `SYNC CAB 1`.** Every item above is there. The power supply readings are not blank.

**B changes it to**

- Comments: `Sync comment from B`
- Power supply line to neutral: `120`
- Diode name: `Diode B`
- Controller notes: `Controller note B`
- Ground fail reason: `Paint on lug`
- Upload.

**A downloads.** Those five values are B’s. The other equipment is still there. The cabinet was not duplicated and the supply list was not emptied.

| Check | A → B | B → A |
|---|---|---|
| Cabinet name, location, comments | | |
| Rack checks (HMI and monitor on, UPS and KVM off) | | |
| Power supply readings and comment | | |
| Distribution block | | |
| Diode, media converter, baseplate | | |
| Network equipment | | |
| Controller row, including notes | | |
| Workstation row | | |
| Inspection checks and ground fail reason | | |
| Failed fan name and part number | | |

## 4. Assign real equipment to the cabinet

Skip this section if `SYNC TEST` has no imported controllers or workstations.

**A does this**

- On the cabinet, pick a real controller from the list and assign it. Upload.
- B downloads. That controller shows on the cabinet, and on the customer equipment list it is assigned to `SYNC CAB 1`.
- B assigns a workstation to the same cabinet. Upload.
- A downloads. The workstation is on the cabinet and shows assigned to `SYNC CAB 1`.

| Check | A → B | B → A |
|---|---|---|
| Assigned controller stays on the cabinet | | |
| Assigned workstation stays on the cabinet | | |

## 5. Node maintenance

Open the session → node maintenance. Use one controller and one computer. If the test customer has none, add a custom controller named `SYNC CTRL` and a custom computer named `SYNC PC` (name, type, model, serial), then upload before the checks.

**A does this on the controller**

- Performance / free time: `42`
- Check DV HF, Redundancy, Cold restart, and Errors.
- Notes: `Maint note A`
- Mark Done.
- Upload.

**A does this on the computer**

- Check DV HF, OS, and McAfee.
- Notes: `PC maint note A`
- Upload. (Same upload is fine.)

**B downloads.** The checks, the number 42, both notes, and Done are still set.

**B changes it to**

- Performance: `17`
- Controller notes: `Maint note B`
- Clear McAfee on the computer.
- Upload.

**A downloads.** Performance is 17, the controller note is B’s, and McAfee is off. The other checks are still on.

| Check | A → B | B → A |
|---|---|---|
| Custom node name, type, model, serial (if you added one) | | |
| Performance number | | |
| Controller checks, note, and Done | | |
| Computer checks and note | | |

## 6. PM notes

Session → PM notes.

**A checks** Database, Graphics, and Keyboards cleaned.

**A types**

- Additional work: `Replaced the north fan.`
- Troubleshooting: `Found a loose wire.`
- Recommendations: `Order fan FAN-PN-1.`
- Leave the page. Upload.

**B downloads.** Those three boxes are checked and the three notes match.

**B changes it to**

- Also check Monitors cleaned.
- Recommendations: `Order two fans.`
- Upload.

**A downloads.** Monitors is checked and the recommendation is B’s sentence. The other notes are still there.

| Check | A → B | B → A |
|---|---|---|
| Backup and cleaning checks | | |
| Additional work, troubleshooting, recommendations | | |

## 7. One diagnostic

Session → diagnostics. Add one error.

**A enters**

- Controller: `CTRL A`
- Card: `3`
- Channel: `12`
- Error type: `Bad channel`
- Description: `Channel 12 stuck`
- Notes: `Diag note A`
- Upload.

**B downloads.** That error is on the session with the same card, channel, and notes.

**B changes the note to** `Diag note B` and uploads.

**A downloads.** The note is B’s. The error was not duplicated.

| Check | A → B | B → A |
|---|---|---|
| Controller, card, channel, error type | | |
| Description and notes | | |

## 8. I&I

Use a new session on the same customer, type **I&I**, label `I&I area`. Or use the I&I area on the PM session if that is where your build shows it.

**A fills the header**

- DeltaV system ID: `SYNC-DV-1`
- Location: `North wall`
- Performed by: `A Tester`
- Date: today
- Customer name on the form: `Sync Test Company`
- Prepared for: `Sync Test Company`
- Initials: `AT`

**A on the checklist:** one line, answer **Fail**, comment `Door switch loose`, recorded value `12`.

**A on equipment used:** manufacturer `Fluke`, type `87V`, serial `FL-1`, recalibration date a month from today.

**A checks** the clamp-on meter and the digit DVM as equipment on hand, if those boxes are on the form.

Upload.

**B downloads.** Header, the failed line, the comment, the value, and the Fluke row are there.

**B changes** initials to `BT` and the checklist comment to `Door switch replaced`. Upload.

**A downloads.** Initials and the comment are B’s.

| Check | A → B | B → A |
|---|---|---|
| I&I header | | |
| Checklist answer, comment, recorded value | | |
| Equipment on hand | | |
| Equipment used (make, type, serial, date) | | |

## 9. Dell dispatch draft

Only if you want to test Dell. Save a **draft**. Do not submit it to Dell unless you mean to.

**A starts a dispatch**

- Service tag: `SYNC123`
- Part number: `PN-SYNC`
- Part description: `Test drive`
- Qty: `1`
- Troubleshooting: `Drive light amber.`
- Primary contact: `Pat Tester`, `555-0142`, `sync-test@example.com`
- Ship to: `100 Sync Lane`, `Houston`, `TX`, `77001`
- Reference PO: `PO-SYNC-1`
- Save draft. Upload.

**B downloads.** The draft is on the customer with that tag, part, note, contact, and address.

**B changes** the troubleshooting note to `Drive light green after reseat.` Upload.

**A downloads.** The note is B’s. Status is still draft.

| Check | A → B | B → A |
|---|---|---|
| Tag, part, qty, PO | | |
| Contact and ship-to address | | |
| Troubleshooting note | | |

The attached file, if you add one, stays on the tablet that attached it. That is expected. Do not fail the test for that.

## 10. Remove something

**A** deletes the site note, or deletes a second cabinet you added only for this step. Upload.

**B downloads.** That note or cabinet is gone. `SYNC CAB 1` and the customer are still there.

| Check | A → B | B → A |
|---|---|---|
| Deleted item is gone on the other tablet | | |
| The rest of the test customer is still there | | |

## 11. Look for damage

After the last download, on both tablets:

| Check | Pass |
|---|---|
| Only one `SYNC TEST` customer | |
| Only one session for Area 1 | |
| Only one `SYNC CAB 1` | |
| Power supply readings are still filled in | |
| Controller note, PM recommendations, and the diagnostic are not blank | |
| Nothing you typed in an earlier section disappeared | |

## Do not expect these to sync

| Thing | What happens |
|---|---|
| A new login user | Stays on the tablet where you created it |
| Cabinet photos | Not stored for sync |
| A file attached to a Dell dispatch | Stays on the tablet that attached it |
| The internal id and “synced” flag | You never type these. The test fails only if a record duplicates or comes back blank |

## When you are done

Delete the `SYNC TEST` customer from one tablet and upload, then download on the other, so the test customer does not stay in the live system.
