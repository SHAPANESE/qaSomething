# Capturing the evidence and posting it

Use this guide to capture evidence and prepare the finding for optional publication.

## Capturing the evidence — use the tools that already exist

**The annotated capture** — run `qa-explain/assets/annotate.js` in the browser, editing
only its CONFIG block (`title`, `marks`, `notes`). It returns a report of what it marked; read it
before writing the report. A `found: false` means a number in your legend points at nothing.

Its boxes are `position:fixed` and use viewport coordinates, so **re-annotate after any resize or
navigation** — never reuse an overlay across a viewport change — and screenshot the viewport, not
`fullPage`. Check the frame before you attach it: too narrow clips the layout, too wide pads it with
dead space, and both read as sloppy.

For a "the screen disagrees with the source of truth" defect, put BOTH values on the capture: the
rendered value and, beside it, what the API or DB returned at that same moment. Fetch it from
inside the page (`fetch(url, { credentials: 'include' })`) so it is provably the same session and
the same instant — a screenshot of the UI next to a separate terminal dump proves much less. The
`extra` lines in CONFIG are where that fetched value goes; do not build a panel by hand for it.

## Saving and publishing the evidence

1. Save the capture alongside the finding and embed it under **Evidence** with a relative path.
   Use alt text that describes the defect, such as "Size column shows '-' for rows with a size".
2. When the user specifies a destination and confirms publication, use its configured integration.
   Embed the capture inline if supported or attach it to the finding. Check that the destination
   accepted both the report and the evidence.
3. Return the local paths and, when published, the destination link or ID. If publication or
   attachment fails, report the specific failure and share the local draft and capture.

