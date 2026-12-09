# Inventory investigation (work in progress)

Baseline: `cb7579a` (PR #5 already merged). This is not a v1.3.0 release and the customer's reported 154 → 152 incident is **not confirmed**. No customer database was examined or changed.

## Sale trace and important distinction

POS builds each cart line from a `Part.id`; `sell` reads that part within one all-store read/write IndexedDB transaction, deducts stock, records the movement and invoice, and writes the operation ID before commit. POS refreshes its catalogue after completion. A duplicate operation ID is checked in that same transaction. Automated tests exercise single-unit, repeated, and concurrent submissions. Invoice payment is a separate operation and does not deduct stock. Job-card parts are deducted when invoiced. There is no separate product-color entity; colors must be represented as distinct parts/SKUs. Legacy import explicitly warns that a separate Colour field is not imported.

A concrete alternate explanation for the exact numbers exists: `components` paired stock stores the sum of left and right pieces. Selecting **one pair**, the POS default for a paired item, deducts one left plus one right, so a total of 154 becomes 152 with a single stock movement of -2. Selecting one left or right piece instead deducts one. This is the existing documented paired-product behavior, not proof that the customer selected a pair or that this explains their report. Confirm using the actual product's `pairMode`, side counts, invoice line `piece` and quantity, and invoice-linked stock movement(s); do not alter balances based on this hypothesis.

## Confirmed separate defects

- A component adjustment dialog sent its old snapshot for both sides even when only one was entered. A sale while the dialog was open could be overwritten on the other side. Unentered sides are now omitted, and an entered side is rejected if it changed since the dialog opened.
- Closing the completed-sale receipt previously retained the old cart and operation ID. A subsequent checkout could return the old invoice rather than create a new sale. Closing now starts a fresh cart, as the existing New sale action does. UI behavior still needs browser verification.
- On schema upgrade, the existing migration inferred each missing side from the whole total. A component record with qty 154 and missing sides became 154 left + 154 right = 308. A regression test reproduced this. The migration now stamps without rewriting inventory; ambiguous/inconsistent component stock is blocked from stock-changing operations until an explicit count of both sides is entered. No historical quantities are automatically repaired.
- Changing a part's tracking mode could reinterpret its existing quantity or past movements. Mode changes are now blocked when stock or movement history exists.
- PR #5 already fixed double restoration when a void follows a return and over-return through repeated return lines.

## Remaining risks / limitations

- Real-browser reload, PWA offline/installation, all-module UI workflows and the reported customer's specific sequence have not been verified. Automated IndexedDB tests use fake-indexeddb, not a browser.
- No completed-invoice line editing flow was found; testing a quantity change on an existing completed invoice is not supported by the current UI/transaction API.
- The migration is called on startup after initialization, and runs for workspaces with a schema stamp below the current version (or existing unversioned workspaces); a current stamp prevents a second run. It creates an upgrade snapshot and then stamps the version. Snapshots above 12 MB contain metadata only, not a full recoverable copy. The revised migration does not reverse changes made by older versions. An IndexedDB schema upgrade in the existing `openDB` code also deletes named legacy stores; its safety on real legacy installations still needs review. No customer workspace was migrated during this investigation.
- When a component record is inconsistent, both physical side counts must be explicitly entered in Inventory → Adjust; the correction creates an adjustment movement, even where the total delta is zero. Existing counts must be reviewed, not guessed. The formatted stock display now flags inconsistent side counts; other screens and exports still need browser review.
- An absolute physical count deliberately sets the entered side; the UI rejects a concurrent change to an entered side, so the user must recount. Other inventory paths and historical data still need further review.
- Do not silently reconcile old balances. Retain backups and examine discrepancies separately.
