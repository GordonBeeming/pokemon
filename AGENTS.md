# Repository workflow

Work directly in this repository's main checkout on `main`. This is an explicit
exception to the global `gb/...` branch and sprig worktree rules. Apply feature
work, fixes, tests, and documentation changes here without creating or switching
branches or worktrees.

After each completed batch of work, run the relevant checks and obtain an
independent review, then create a signed commit on `main`, push it, and deploy
the web app with any required database migrations. Verify the live deployment
before reporting the batch complete. This is standing authorization for those
steps in this repository; deliver completed work to the live app rather than
leaving it only in the local checkout.

Keep unrelated local changes intact and out of the batch's commit. The remaining
global rules, including secret handling and commit signing, still apply.

## Fan-art cards

Publish every fan-art card in the shared catalogue using the
[unofficial fan-art runbook](docs/unofficial-fan-art.md). Look for a clear image
of the exact printing online first. If none is available, use the supplied
photo with Gordon's approval to crop it, or ask for a separate photo.

A request to add or publish fan-art cards authorizes their direct publication to
production D1 after local checks and independent review. Create the entries as
private cards through the authenticated app and verify both artwork sizes. Use
Wrangler to add the `fan-art` source and clear `owner_id` for the exact card IDs.
This is the fan-art exception to the shared environment SQL rule. Keep the
reviewed SQL and verification output as evidence for the data operation. Follow
the repository workflow for code and documentation changes. Verify that every
account can add its own copy or place it in a binder.

## Responsive usability checks

Every UI test plan and acceptance check must cover phone, tablet, and desktop.
For each batch affecting the UI or user flows, verify representative phone and
tablet sizes in both portrait and landscape, alongside desktop. Exercise the
affected tasks, including navigation, forms, dialogs, scrolling, and touch-sized
controls; check for clipping, unwanted horizontal overflow, and unreachable
actions. Automated UI tests must run the affected tasks at phone and tablet sizes
in portrait and landscape, as well as desktop, and assert that content fits and
actions remain reachable. Capture before-and-after screenshots at the affected
sizes, and fix usability failures on every supported layout before committing
and deploying.
