# HTML to Figma

A Figma plugin that turns an uploaded HTML file into editable Figma layers.

## Install (Figma desktop app)

1. Open the Figma **desktop app** (development plugins don't load in the browser).
2. Open any design file, then go to **Plugins → Development → Import plugin from manifest…**
3. Pick `manifest.json` from this folder.
4. Run it from **Plugins → Development → HTML to Figma**.

## Use

1. Drop your `.html` file onto the plugin, or click to browse.
   If the page uses local CSS, images or fonts, select or drop those files too.
   The plugin matches them by file name and lists anything still missing.
2. Choose a viewport width (Desktop 1440, Tablet 768, Mobile 390 or custom).
3. Click **Convert to Figma**. A new frame appears in the middle of the canvas.

Try it with `sample/sample.html`.

## How it works

- `ui.html` renders the page in a hidden iframe at the width you chose and waits for fonts and images.
  It then walks the DOM and reads each element's position and computed styles.
- Each element becomes a **frame** with fills, gradients, borders, corner radii, shadows, background blur, opacity and clipping.
- A paragraph with inline formatting (bold, links, spans) becomes **one text layer** with styled ranges.
  Font family, weight, italic, size, colour, line height, letter spacing, underline/strike-through and text-transform carry over.
- `<img>`, CSS background images, `<canvas>` and video posters become **image fills**, re-encoded to PNG.
- Inline `<svg>` becomes **editable vectors**.
- Inputs, textareas and selects show their value or placeholder. Checkboxes and radios are drawn as boxes.
- Fonts are matched to what's installed in Figma, falling back to Inter.

## Limitations

- Layers are absolutely positioned. Flexbox and grid are not converted to auto layout.
- `::before` / `::after` pseudo-elements, CSS transforms (rotation), filters, text shadows and gradient text are skipped.
- Remote images only load if their server allows cross-origin requests. Otherwise they appear as grey boxes.
- Fonts that aren't available in Figma are replaced by the closest match or Inter.
