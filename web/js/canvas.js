// Canvas rendering and interaction

// Cells are CELL_H tall and CELL_W wide, holding 2xBLOCK_ROWS subpixels. The width
// follows the cell aspect (width / height) the user previews, to match the
// terminal the art is for (see setCellAspect). By default it is a typical
// terminal's 0.5; the glyph styles in style.css are sized for 18x34 cells.
const CELL_H = 34;
const GLYPH_CELL_W = 18;
const DEFAULT_CELL_ASPECT = 0.5;
let CELL_W = DEFAULT_CELL_ASPECT * CELL_H;

// The cell aspects the editor accepts (terminals are around 0.45-0.55)
const CELL_ASPECT_RANGE = [0.3, 0.8];
function isCellAspect(aspect) {
    return aspect >= CELL_ASPECT_RANGE[0] && aspect <= CELL_ASPECT_RANGE[1];
}

// Subpixel edges within a cell, in CSS px from its top-left corner: the
// whole cell split into 2 columns and 2, 3 or 4 rows of equal parts, as a
// terminal draws quadrants, sextants and octants (the grid, when shown, is
// painted over the cell's outermost pixel). Drawing, hit-testing and the
// subpixel overlays all use these.
const SUB_X_EDGES = [0, CELL_W / 2, CELL_W];
function subRowEdge(row, rows) { return CELL_H * row / rows; }

// Subpixel rows per cell the subpixel tools work in (2 quadrants, 3
// sextants, 4 octants; see CanvasRenderer.blockRows): subpixel
// coordinates are (2 * x + col, BLOCK_ROWS * y + row)
let BLOCK_ROWS = 3;

// Set the cell width for a cell aspect (width / height). Only how cells are
// drawn changes, never the art. Takes effect on the next render (or, for an
// offscreen drawing, at once: see collab.js).
function setCellWidthForAspect(aspect) {
    // In 1/64 px: binary fractions add up exactly, so a cell's right edge and
    // the next one's left edge round to the same device pixel (no gaps)
    CELL_W = Math.round(aspect * CELL_H * 64) / 64;
    SUB_X_EDGES[1] = CELL_W / 2;
    SUB_X_EDGES[2] = CELL_W;
}

// Overlays on the overlay canvas, bottom to top (see setOverlay)
const OVERLAY_ORDER = ['hover', 'hover-subpixel', 'image-crop', 'paste', 'image-handle', 'paste-subpixel', 'box', 'box-subpixel', 'selection', 'subpixel-selection'];

// Where a copy is shared with the editor's other tabs (see shareClipboard)
const SHARED_CLIPBOARD_KEY = 'motd-editor.clipboard';

// Box/line style drawn with subpixels instead of box-drawing characters
const SUBPIXEL_STYLE = 4;

// Left / top edge (CSS px) of subpixel column sx / row sy
function subpixelEdgeX(sx) { return Math.floor(sx / 2) * CELL_W + SUB_X_EDGES[sx % 2]; }
function subpixelEdgeY(sy) { return Math.floor(sy / BLOCK_ROWS) * CELL_H + subRowEdge(sy % BLOCK_ROWS, BLOCK_ROWS); }

// Cap on the grid canvas's backing store, in device pixels (see render)
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024;

// The cell holding subpixel (sx, sy)
function subpixelCell(sx, sy) {
    return { x: sx >> 1, y: Math.floor(sy / BLOCK_ROWS) };
}

// The cells covering a rect in subpixel coordinates
function subpixelToCellRect(r) {
    return { x1: Math.floor(r.x1 / 2), y1: Math.floor(r.y1 / BLOCK_ROWS), x2: Math.floor(r.x2 / 2), y2: Math.floor(r.y2 / BLOCK_ROWS) };
}

// Points ({ x, y }) as rects, consecutive ones on a row merged into one
function runsOf(points) {
    const rects = [];
    for (const { x, y } of points) {
        const r = rects[rects.length - 1];
        if (r && r.y1 === y && x === r.x2 + 1) r.x2 = x;
        else if (r && r.y1 === y && x === r.x1 - 1) r.x1 = x;
        else rects.push({ x1: x, y1: y, x2: x, y2: y });
    }
    return rects;
}

// Grid points on the straight line from (x0, y0) to (x1, y1), both ends
// included, stepping one point at a time (Bresenham)
function linePoints(x0, y0, x1, y1) {
    const points = [];
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
    const stepX = x0 < x1 ? 1 : -1, stepY = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
        points.push({ x: x0, y: y0 });
        if (x0 === x1 && y0 === y1) return points;
        const e2 = 2 * err;
        if (e2 >= dy) { err += dy; x0 += stepX; }
        if (e2 <= dx) { err += dx; y0 += stepY; }
    }
}

// Grid points of the ellipse filling a rect (inclusive), row by row: all,
// and split into its outline (points with a neighbour up, down, left or
// right outside: a thin line that still closes off the inside) and inside
function ellipsePoints(x1, y1, x2, y2) {
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, a = (x2 - x1) / 2 + 0.5, b = (y2 - y1) / 2 + 0.5;
    const isIn = (x, y) => ((x - cx) / a) ** 2 + ((y - cy) / b) ** 2 <= 1;
    const all = [], outline = [], inside = [];
    for (let y = y1; y <= y2; y++) {
        for (let x = x1; x <= x2; x++) {
            if (!isIn(x, y)) continue;
            all.push({ x, y });
            (isIn(x - 1, y) && isIn(x + 1, y) && isIn(x, y - 1) && isIn(x, y + 1) ? inside : outline).push({ x, y });
        }
    }
    return { all, outline, inside };
}

// Parts of rect a (inclusive grid coords) not in rect b: up to 4 rects
function rectMinus(a, b) {
    if (b.x1 > a.x2 || b.x2 < a.x1 || b.y1 > a.y2 || b.y2 < a.y1) return [a];
    const parts = [];
    if (a.y1 < b.y1) parts.push({ x1: a.x1, y1: a.y1, x2: a.x2, y2: b.y1 - 1 });
    if (a.y2 > b.y2) parts.push({ x1: a.x1, y1: b.y2 + 1, x2: a.x2, y2: a.y2 });
    const y1 = Math.max(a.y1, b.y1), y2 = Math.min(a.y2, b.y2);
    if (a.x1 < b.x1) parts.push({ x1: a.x1, y1, x2: b.x1 - 1, y2 });
    if (a.x2 > b.x2) parts.push({ x1: b.x2 + 1, y1, x2: a.x2, y2 });
    return parts;
}

// How long a blinking cell's ink shows, and then hides, in the preview
const BLINK_MS = 500;

// Normalised rect { x1, y1, x2, y2 } spanning two points
function normRect(a, b) {
    return {
        x1: Math.min(a.x, b.x), y1: Math.min(a.y, b.y),
        x2: Math.max(a.x, b.x), y2: Math.max(a.y, b.y)
    };
}

class CanvasRenderer {
    constructor(containerEl) {
        this.container = containerEl;
        this.canvas = null;
        this.tool = 'draw'; // draw, erase, char, text, box, line, select, select-subpixel, pick
        this.selectedChar = null;
        this.fgColor = defaultFG();
        this.bgColor = defaultBG();
        this.bold = false;          // text style drawn cells get (see applyCurrentColors)
        // What the user sees and edits: 'both', 'ink' (lit subpixels and
        // characters, in their ink; paper hidden and never changed) or
        // 'paper' (each cell's paper; art hidden and never changed). See
        // editView: the AI add-on sets editOverride for its operations.
        this.view = 'both';
        this.editOverride = null;
        this.inverse = false;
        this.blink = false;         // drawn cells blink (see applyCurrentColors)
        // How blinking cells show (see setBlinkPreview): 'play' (blinking),
        // or paused with their ink 'on' or 'off'
        this.blinkPreview = 'on';
        this.blinkHidden = false;   // their ink is hidden right now
        this.blinkMarks = true;     // they are marked (while paused)
        this._blinkTimer = null;
        this.onSelection = null;    // called when a selection is made or dropped (the toolbar)
        this.isDrawing = false;
        this.lastPoint = null;     // Previous point of a draw/erase/symbol stroke
        this.toolbar = null; // Set by app.js

        // Selection state (cell-level for 'select' tool)
        this.selection = null;      // { x1, y1, x2, y2 } normalized (x1 <= x2, y1 <= y2)
        this.selectionStart = null; // { x, y } start point during drag
        this.clipboard = null;      // 2D array of cells (char-level)
        this.onPasteMode = null;    // called when pasteMode changes (the toolbar's Paste panel)
        this.pasteMode = false;     // Waiting for click to place paste
        this.pasteTransparent = false; // pasting leaves what the copy lacks as it is (see pasteCell)

        // Subpixel selection state (subpixel-level for 'select-subpixel' tool),
        // same shapes as above but in subpixel coords
        this.subpixelSelection = null;
        this.subpixelSelectionStart = null;
        // Subpixel rows per cell the user's subpixel tools use (BLOCK_ROWS,
        // see setBlockRows): 2 quadrants, 3 sextants, 4 octants. Cells keep
        // their own until drawn on.
        this.blockRows = BLOCK_ROWS;
        // Drawing in a cell whose lit subpixels have another ink colour
        // clears them instead of recolouring them (see paintSubpixel)
        this.clearOtherInk = false;
        this.subpixelCopy = null;           // { rows, data: 2D array of {filled, fg, bg} } (see subpixelClipboard)

        // Image being placed (see startImagePaste): { image, cols, rows,
        // locked, x, y, options, cells }; onImagePaste(it, or null when it
        // ends) is called on every change (the toolbar's Image panel)
        this.imagePaste = null;
        this.onImagePaste = null;
        this._wheel = 0;            // wheel movement not yet turned into a resize step

        // Text tool state
        this.textCursor = null; // { x, y } cell coordinates, or null

        // Box/line tool state
        this.dragStart = null;      // { x, y } cell where the drag began
        this.dragEnd = null;        // { x, y } current cell
        this.boxLineStyle = 1;      // 0=none, 1=light, 2=heavy, 3=double, 4=subpixels (SUBPIXEL_STYLE), 5=rounded (ROUNDED_STYLE)
        this.boxFillMode = 0;       // 0=no fill, 1=fill & clear, 2=recolor only
        this.linePath = 's';        // the paper view's line: 's' (two knees) or 'straight' (see linePathCells)

        // Draw/erase tool state
        this.brushCell = false;     // Paint whole cells instead of subpixels

        // Grid canvas drawing state (see render / drawCell)
        this.ctx = null;                // 2D context of the grid canvas
        this.showGrid = false;          // 1px grid lines over the cells (see setShowGrid)
        this.lightTerminal = false;     // simulate a light terminal (see setLightTerminal)
        this.cellAspect = DEFAULT_CELL_ASPECT; // cell width / height (see setCellAspect)
        this.zoom = 1;                  // view scale (see setZoom)
        this.onRender = null;           // called after each render (the toolbar's rulers)
        this._onPixelRatioChange = () => this.render();
        this._glyphStyles = new Map();  // .glyph-* class → { font, transform, baseline }
        this._shadePatterns = new WeakMap(); // context → shade + colour → CanvasPattern (see fillShape)
        this._origin = [0, 0];          // device origin of the canvas being drawn on (see drawCellsImage)
        this._pasteImages = new Map();  // cached cell paste preview images (see pastePreviewImage)
        this._pasteImagesFor = null;    // ... for this clipboard
        this._requestedFonts = new Set();

        // Selection / preview outlines and the hover box (see setOverlay)
        this.overlayCtx = null;         // 2D context of the overlay canvas
        this._overlayRects = {};        // kind → { rects, subpixel }
        this._overlayDrawn = {};        // kind → device-pixel rects drawing it
        this._hover = null;             // hover box rect, or null
        this._hoverSub = null;          // hovered subpixel (subpixel tools), or null
        this._cursorEl = null;          // the text cursor's element
        this._pastePreviewKey = null; // Last previewed paste position

        // Undo/redo (see history.js). strokeOpen: a mouse stroke's step is open.
        this.history = new EditHistory(this);
        this.strokeOpen = false;

        this.setupEventListeners();
        this.setupKeyboardShortcuts();
    }

    setupEventListeners() {
        this.container.addEventListener('mousedown', (e) => this.handleMouseDown(e));
        this.container.addEventListener('mouseleave', () => {
            this.updateHover(null);
            this.updatePointerInfo(null);
        });

        // Moves and releases are handled at window level, so a drag keeps
        // going when the pointer leaves the canvas: select, box and line drags
        // track it clamped to the canvas edges, draw/erase/symbol strokes pause
        // until it comes back, and the drag finishes wherever the button is
        // released. Paste preview also tracks the pointer outside the canvas.
        window.addEventListener('mousemove', (e) => this.handleMouseMove(e));
        window.addEventListener('mouseup', () => {
            if (this.isDrawing) this.handleMouseUp();
        });

        // Canvas text doesn't redraw by itself like DOM text: redraw when web
        // fonts finish loading (see also watchPixelRatio)
        if (document.fonts) {
            document.fonts.addEventListener('loadingdone', () => {
                this._glyphStyles.clear(); // font metrics may have changed
                this.drawAll();
            });
        }

        // Image paste: the wheel over the canvas resizes it (Ctrl+wheel still
        // zooms the page)
        window.addEventListener('wheel', (e) => {
            const area = this.container.closest('.canvas-scroll') || this.container.parentElement;
            if (!this.isImagePaste() || e.ctrlKey || !area.contains(e.target)) return;
            e.preventDefault();
            // Shift+wheel scrolls sideways in some browsers
            this._wheel += (e.deltaY || e.deltaX) * (e.deltaMode ? 33 : 1);
            if (Math.abs(this._wheel) < 50) return;
            this.resizeImagePaste(this._wheel < 0 ? 1 : -1, e.shiftKey);
            this._wheel = 0;
        }, { passive: false });

        // Dropping an image file starts placing it (and dropping other files
        // doesn't open them in place of the editor)
        window.addEventListener('dragover', (e) => {
            if (e.dataTransfer.types.includes('Files')) e.preventDefault();
        });
        window.addEventListener('drop', (e) => {
            if (!e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            const file = [...e.dataTransfer.files].find(f => f.type.startsWith('image/'));
            if (file) this.startImagePaste(file, e);
        });

        // Ctrl+V: an image, text or the editor's own clipboard
        document.addEventListener('paste', (e) => {
            this._pasteEventSeen = true;
            if (e.target.closest && e.target.closest('input, textarea, [contenteditable]')) return;
            e.preventDefault();
            const item = [...e.clipboardData.items].find(i => i.kind === 'file' && i.type.startsWith('image/'));
            if (item) this.startImagePaste(item.getAsFile());
            else this.handlePaste(e.clipboardData.getData('text/plain'));
        });

        // Prevent context menu on right-click
        this.container.addEventListener('contextmenu', (e) => e.preventDefault());
    }

    setTool(tool) {
        if (tool !== this.tool) {
            this.cancelDrag();
        }
        this.tool = tool;
        if (tool !== 'char') {
            this.selectedChar = null;
        }
        if (tool !== 'select') {
            this.clearSelection();
        }
        if (tool !== 'select-subpixel') {
            this.clearSubpixelSelection();
        }
        if (tool !== 'select' && tool !== 'select-subpixel') {
            this.pasteMode = false;
            this.clearPastePreview();
        }
        if (tool !== 'text') {
            this.clearTextCursor();
        }
        this.history.breakGroup();
        // The hover box and readout depend on the tool (subpixel or not)
        if (this._hoverEvent) {
            this.updateHover(this._hoverEvent);
            this.updatePointerInfo(this._hoverEvent);
        }
    }

    isSelectTool() {
        return this.tool === 'select' || this.tool === 'select-subpixel';
    }

    isSubpixelMode() {
        return this.tool === 'select-subpixel';
    }

    setupKeyboardShortcuts() {
        // Shift squares a box or rounds an ellipse being dragged, at once
        for (const type of ['keydown', 'keyup']) {
            document.addEventListener(type, (e) => {
                if (e.key !== 'Shift' || !this.dragStart || !this._lastPointerEvent) return;
                const { clientX, clientY } = this._lastPointerEvent;
                this.handleShapeToolMove({ clientX, clientY, shiftKey: type === 'keydown' });
            });
        }
        document.addEventListener('keydown', (e) => {
            if (e.target.closest && e.target.closest('input, textarea, dialog')) return;

            // Ctrl+Z - undo, Ctrl+Shift+Z / Ctrl+Y - redo (checked before the
            // text tool, so they also work while typing)
            const key = e.key.toLowerCase();
            if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === 'z' || key === 'y')) {
                e.preventDefault();
                if (key === 'z' && !e.shiftKey) this.undo();
                else this.redo();
                return;
            }

            // Text tool input handling (non-modifier keys only)
            if (this.tool === 'text' && this.textCursor && !e.ctrlKey && !e.metaKey && !e.altKey) {
                if (e.key === 'Escape') {
                    this.clearTextCursor();
                    e.preventDefault();
                    return;
                }
                e.preventDefault();
                // Consecutive typing is one undo step; moving the cursor with
                // the arrow keys starts a new one
                if (e.key.startsWith('Arrow')) this.history.breakGroup();
                this.history.record('Typing', () => this.handleTextInput(e.key), 'text');
                return;
            }

            // Image paste: Enter places it, the arrows move it, +/- resize it
            // (by key position, so Shift is free to make the step fine), M
            // switches colour / mono, D dithering on / off, C cropping
            if (this.isImagePaste() && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const p = this.imagePaste;
                const grow = e.code === 'Equal' || e.code === 'NumpadAdd';
                const shrink = e.code === 'Minus' || e.code === 'NumpadSubtract';
                const k = e.key.toLowerCase();
                if (e.key === 'Enter') {
                    e.preventDefault();
                    this.placeImage();
                    return;
                }
                if (e.key.startsWith('Arrow')) {
                    // Nudge it a cell, or ten with Shift
                    e.preventDefault();
                    const n = e.shiftKey ? 10 : 1;
                    const d = { ArrowLeft: [-n, 0], ArrowRight: [n, 0], ArrowUp: [0, -n], ArrowDown: [0, n] }[e.key];
                    this.moveImageTo({ x: p.x + d[0], y: p.y + d[1] });
                    this.showImagePreview();
                    if (this.onImagePaste) this.onImagePaste(p);
                    return;
                }
                if (k === 'c') {
                    e.preventDefault();
                    this.setImageCropping(!p.cropping);
                    return;
                }
                if (grow || shrink || k === 'm' || k === 'd') {
                    e.preventDefault();
                    if (grow || shrink) {
                        this.resizeImagePaste(grow ? 1 : -1, e.shiftKey);
                        return;
                    }
                    if (k === 'm') {
                        p.mono = !p.mono;
                    } else {
                        p.strength = p.strength ? 0 : 1;
                    }
                    this.updateImagePaste();
                    return;
                }
            }

            // Escape - cancel a box/line drag, clear selection
            if (e.key === 'Escape') {
                this.cancelDrag();
                this.clearSelection();
                this.clearSubpixelSelection();
                this.pasteMode = false;
                this.clearPastePreview();
                this.endImagePaste();
                return;
            }

            // Ctrl on Windows/Linux, Cmd on macOS
            const mod = e.ctrlKey || e.metaKey;

            // Ctrl+C - copy (leave the native copy alone when nothing is selected)
            if (mod && e.key === 'c') {
                if (this.isSubpixelMode() && this.subpixelSelection) {
                    e.preventDefault();
                    this.copySelectionSubpixel();
                } else if (this.selection) {
                    e.preventDefault();
                    this.copySelection();
                }
                return;
            }

            // Ctrl+X - cut
            if (mod && e.key === 'x') {
                if (this.isSubpixelMode() && this.subpixelSelection) {
                    e.preventDefault();
                    this.recordEdit('Cut', () => this.cutSelectionSubpixel());
                } else if (this.selection) {
                    e.preventDefault();
                    this.recordEdit('Cut', () => this.cutSelection());
                }
                return;
            }

            // Ctrl+V - paste: handled by the paste event, which has the
            // clipboard's image or text. Browsers that send none (no editable
            // element focused) get the text through the clipboard API.
            if (mod && e.key === 'v') {
                this._pasteEventSeen = false;
                setTimeout(() => { if (!this._pasteEventSeen) this.handlePaste(); });
                return;
            }
        });
    }

    // Called from the character palette, which is only shown for the char tool
    setSelectedChar(charCode) {
        this.selectedChar = charCode;
    }

    // Run fn with other subpixel rows (an AI operation's; blockRows stays
    // the user's)
    withBlockRows(rows, fn) {
        const saved = BLOCK_ROWS;
        BLOCK_ROWS = rows;
        try {
            return fn();
        } finally {
            BLOCK_ROWS = saved;
        }
    }

    // Change the subpixel rows from the user's controls: subpixel selections
    // and drags are in the old ones, so they end; a subpixel paste or an
    // image being placed is shown again in the new ones
    setBlockRows(rows) {
        if (rows === BLOCK_ROWS) return;
        this.cancelDrag();
        this.clearSubpixelSelection();
        BLOCK_ROWS = this.blockRows = rows;
        if (this.imagePaste) this.scheduleImageUpdate();
        if (this.pasteMode) {
            this.clearPastePreview();
            if (this._lastPointerEvent) this.showPastePreview(this._lastPointerEvent);
        }
        if (this._hoverEvent) {
            this.updateHover(this._hoverEvent);
            this.updatePointerInfo(this._hoverEvent);
        }
    }

    // The subpixel copy at the current rows (converted best effort, see
    // resampleGrid, from the rows it was copied in)
    get subpixelClipboard() {
        const copy = this.subpixelCopy;
        if (!copy) return null;
        if (copy.rows === BLOCK_ROWS) return copy.data;
        if (copy.at?.rows !== BLOCK_ROWS) {
            copy.at = { rows: BLOCK_ROWS, data: resampleGrid(copy.data, copy.rows, BLOCK_ROWS, {
                set: d => d?.filled, make: (d, on) => d && { ...d, filled: on }
            }) };
        }
        return copy.at.data;
    }

    get pasteMode() {
        return this._pasteMode;
    }

    set pasteMode(on) {
        const changed = this._pasteMode !== on;
        this._pasteMode = on;
        if (changed && this.onPasteMode) this.onPasteMode(on);
    }

    // A clipboard cell as a transparent paste places it: what it doesn't
    // have stays as it is under it. With no ink (no lit subpixels, no
    // character) it pastes only its paper, with the terminal's own paper (or
    // keep) only its ink, with neither nothing (null), also when the view
    // pastes only what it lacks. Not transparent: the cell as it is.
    pasteCell(cell) {
        // (an image being placed has its own transparency)
        if (!this.pasteTransparent || !cell || this.imagePaste) return cell;
        const view = this.editView();
        // Inverse shows its colours swapped in the both view: a blank is a block
        if (view === 'both' && cell.inverse) return cell;
        // A wide char's tail has nothing of its own
        const noInk = !!cell.paperOnly || cell.type === 'wide-tail' ||
            (cell.type === 'block' && !cell.subpixels.flat().some(Boolean));
        const noPaper = !!cell.bg.keep || !!cell.bg.default;
        if ((noInk && noPaper) || (view === 'ink' && noInk) || (view === 'paper' && noPaper)) return null;
        if (noPaper) return { ...cell, bg: keepColor('bg') };
        if (noInk) return { ...cell, paperOnly: true };
        return cell;
    }

    // As pasteCell, for one entry of the subpixel clipboard: an unlit
    // subpixel pastes only its cell's paper, a terminal's own paper isn't pasted
    pasteSubpixel(data) {
        if (!this.pasteTransparent) return data;
        const view = this.editView();
        if (view === 'both' && data.inverse) return data;   // as in pasteCell
        const noInk = !!data.paperOnly || !data.filled;
        const noPaper = !data.bg || !!data.bg.keep || !!data.bg.default;
        if ((noInk && noPaper) || (view === 'ink' && noInk) || (view === 'paper' && noPaper)) return null;
        if (noPaper) return { ...data, bg: null };
        if (noInk) return { ...data, paperOnly: true };
        return data;
    }

    setFgColor(color) {
        this.fgColor = color;
    }

    setBgColor(color) {
        this.bgColor = color;
    }

    // --- Undo / redo ---
    //
    // Every write to canvas cells must be preceded by beforeChange() for the
    // cells it writes (or snapshotCanvas() when the whole canvas changes), so
    // the open undo step keeps their "before" copies.
    //
    // Collaboration API: wrap any sequence of editor operations in
    // recordEdit(label, fn), or history.begin(label) ... history.end(), to make
    // it one undo step named `label` (nested steps collapse into the outer one).
    // undo() / redo() apply and repaint; history.undoLabel() names the step.

    recordEdit(label, fn) {
        return this.history.record(label, fn);
    }

    // recordEdit, all or nothing: if fn throws, what it changed is undone
    // (and can't be redone)
    recordEditOrNothing(label, fn) {
        const top = this.history.undoStack.at(-1);
        try {
            return this.recordEdit(label, fn);
        } catch (e) {
            if (this.history.undoStack.at(-1) !== top) {
                this.repaintChange(this.history.undo());
                this.history.redoStack.pop();
            }
            throw e;
        }
    }

    // Record the cells in a rect (cell coords, clipped) before writing them;
    // see EditHistory.touchRect
    beforeChange(x1, y1, x2, y2) {
        this.history.touchRect(x1, y1, x2, y2);
    }

    // Record the whole canvas before replacing, resizing or clearing it
    snapshotCanvas() {
        this.history.snapshot();
    }

    // A mouse stroke (mousedown to mouseup) is one undo step
    beginStroke(label) {
        if (this.strokeOpen) return;
        this.strokeOpen = true;
        this.history.begin(label);
    }

    endStroke() {
        if (!this.strokeOpen) return;
        this.strokeOpen = false;
        this.history.end();
    }

    undo() {
        this.applyHistoryChange(() => this.history.undo());
    }

    redo() {
        this.applyHistoryChange(() => this.history.redo());
    }

    // Run an undo/redo and repaint what it changed. Drags and selections are
    // dropped first (which also commits an open stroke, so it can be undone).
    applyHistoryChange(apply) {
        // An image being placed stays: it isn't on the canvas yet
        this.resetInteractionState(true);
        const change = apply();
        if (!change) return;
        this.repaintChange(change);
        // Put the text cursor back where it was at that point (e.g. where
        // undone typing started), in bounds and off wide chars' tails
        const cursor = change.cursor || this.textCursor;
        if (cursor && this.tool === 'text') this.setTextCursor(cursor.x, cursor.y);
    }

    // Repaint what an undo or redo changed
    repaintChange(change) {
        if (change.wholeCanvas) {
            if (this.imagePaste) this.moveImageTo(this.imagePaste);   // the canvas may be smaller
            this.render();
            this.updateStatus();
        } else {
            for (const { x, y } of change.cells) this.updateCell(x, y);
        }
    }

    // The view editing follows: the user's, or editOverride (the AI add-on's
    // operations choose their own)
    editView() {
        return this.editOverride || this.view;
    }

    // The ink and paper drawing gives cells: keep for the one the view hides
    inkColor() {
        return this.editView() === 'paper' ? keepColor('fg') : this.fgColor;
    }

    paperColor() {
        return this.editView() === 'ink' ? keepColor('bg') : this.bgColor;
    }

    // Give a cell the currently picked colours (but not "keep" ones) and
    // text style (not in the paper view). `style`: 'text' (bold and
    // inverse: bold only shows in text), 'char' (inverse: glyphs, box
    // drawing), 'block' (inverse, see blockInverse), 'plain' or null (left
    // as it is). Blink goes with all of them but null.
    applyCurrentColors(cell, style = 'text') {
        const ink = this.inkColor(), paper = this.paperColor();
        if (!ink.keep) cell.fg = { ...ink };
        if (!paper.keep) cell.bg = { ...paper };
        if (style !== null && this.editView() !== 'paper') {
            cell.bold = style === 'text' && this.bold;
            cell.inverse = style === 'text' || style === 'char' ? this.inverse : style === 'block' && this.blockInverse();
            cell.blink = this.blink;
        }
    }

    // Whether subpixel drawing is inverse: it puts the ink where the paper
    // shows, so the Both view only
    blockInverse() {
        return this.inverse && this.editView() === 'both';
    }

    // Show and edit only the ink, only the paper, or both (see this.view)
    setView(view) {
        this.view = view;
        this.cancelDrag();
        this.redrawEverything();
        if (this.imagePaste) this.updateImagePaste();   // converted for the view
        if (this._hoverEvent) {
            this.updateHover(this._hoverEvent);
            this.updatePointerInfo(this._hoverEvent);
        }
    }

    // Give cells ({ x, y }, off-canvas ones skipped) the paper colour, or
    // with `clear` the terminal's own: the paper view's brush, box and line
    paintPaper(cells, clear = false) {
        const paper = clear ? defaultBG() : this.bgColor;
        if (paper.keep) return;
        for (const { x, y } of cells) {
            if (x < 0 || y < 0 || x >= this.canvas.width || y >= this.canvas.height) continue;
            this.setPaper(x, y, paper);
        }
    }

    // The cell whose paper shows at (x, y): a wide char's tail shows its head's
    paperCellAt(x, y) {
        const row = this.canvas.cells[y];
        return row[x].type === 'wide-tail' && x > 0 ? row[x - 1] : row[x];
    }

    // Give the cell at (x, y) the paper `color`: both halves of a wide char,
    // which shows one paper
    setPaper(x, y, color) {
        const row = this.canvas.cells[y];
        if (row[x].type === 'wide-tail' && x > 0) x--;
        if (colorsEqual(row[x].bg, color) && !isWideHead(row[x])) return;
        this.beforeChange(x, y, x + 1, y);
        row[x].bg = { ...color };
        if (isWideHead(row[x]) && x + 1 < row.length) row[x + 1].bg = { ...color };
        this.updateCellRect(x, y, x + 1, y);
    }

    // Start with `canvas` (a restored autosave), or an empty 80x60 one
    loadCanvas(canvas = createCanvas(80, 60)) {
        this.canvas = canvas;
        this.render();
        this.updateStatus();
    }

    render() {
        if (!this.canvas) return;

        // Drawing is in unzoomed CSS px (width x height); the zoom only
        // changes how many device pixels they get
        const width = this.canvas.width * CELL_W;
        const height = this.canvas.height * CELL_H;
        const z = this.zoom;
        this.container.innerHTML = '';
        this.container.style.width = width * z + 'px';
        this.container.style.height = height * z + 'px';

        // Reset caches (innerHTML = '' removed the overlays too)
        this._overlayRects = {};
        this._overlayDrawn = {};
        this._hover = null;
        this._hoverSub = null;
        this._cursorEl = null;
        this._pastePreviewKey = null;

        // The grid is drawn on one <canvas>, sharp on high-DPI screens. The
        // backing store is capped: browsers limit canvas area (iOS Safari to
        // 16.7M pixels), so very large grids get a lower resolution instead.
        this._dpr = window.devicePixelRatio || 1;
        this.watchPixelRatio();
        const scale = Math.min(this._dpr * z, Math.sqrt(MAX_CANVAS_PIXELS / (width * height)));
        const gridCanvas = document.createElement('canvas');
        gridCanvas.className = 'grid-canvas';
        gridCanvas.width = Math.round(width * scale);
        gridCanvas.height = Math.round(height * scale);
        gridCanvas.style.width = width * z + 'px';
        gridCanvas.style.height = height * z + 'px';
        // After a GPU reset the browser restores a blank canvas
        gridCanvas.addEventListener('contextrestored', () => this.drawAll());
        this.container.appendChild(gridCanvas);
        // Opaque (every pixel is drawn), which also lets the browser use
        // subpixel antialiasing for text, like the DOM did
        this.ctx = gridCanvas.getContext('2d', { alpha: false });
        this._pasteImages.clear();   // drawn at the old scale / with the old theme
        // CSS px → device px (drawCell snaps rects to whole device pixels)
        this._scaleX = gridCanvas.width / width;
        this._scaleY = gridCanvas.height / height;

        // Selection / preview outlines and the hover box go on a transparent
        // canvas on top, drawn the same way as the grid lines
        const overlayCanvas = document.createElement('canvas');
        overlayCanvas.className = 'overlay-canvas';
        overlayCanvas.width = gridCanvas.width;
        overlayCanvas.height = gridCanvas.height;
        overlayCanvas.style.width = width * z + 'px';
        overlayCanvas.style.height = height * z + 'px';
        this.container.appendChild(overlayCanvas);
        this.overlayCtx = overlayCanvas.getContext('2d');
        overlayCanvas.addEventListener('contextrestored', () => this.repaintOverlay());

        // The blinking text cursor is an HTML element in a layer above that
        this.overlayLayer = document.createElement('div');
        this.overlayLayer.className = 'overlay-layer';
        this.overlayLayer.style.width = width + 'px';
        this.overlayLayer.style.height = height + 'px';
        this.overlayLayer.style.transform = `scale(${z})`;
        this.container.appendChild(this.overlayLayer);

        this.drawAll();

        // Restore selection highlights after re-render (state outlives the DOM)
        this.updateSelectionDisplay();
        this.updateSubpixelSelectionDisplay();

        // Restore text cursor display after re-render
        if (this.textCursor) {
            this.textCursor.x = Math.min(this.textCursor.x, this.canvas.width - 1);
            this.textCursor.y = Math.min(this.textCursor.y, this.canvas.height - 1);
            this.updateTextCursorDisplay();
        }
        if (this.onRender) this.onRender();
        this.showImagePreview();
    }

    // Re-render at the new resolution when the device pixel ratio changes
    // (browser zoom, moving the window to a screen with another density)
    watchPixelRatio() {
        if (!window.matchMedia) return;
        if (this._pixelRatioQuery) {
            this._pixelRatioQuery.removeEventListener('change', this._onPixelRatioChange);
        }
        this._pixelRatioQuery = window.matchMedia(`(resolution: ${this._dpr}dppx)`);
        this._pixelRatioQuery.addEventListener('change', this._onPixelRatioChange);
    }

    // --- Blink ---

    // Preview blinking cells: 'play' shows and hides their ink as a terminal
    // does, 'on' and 'off' are the two frames of that, still, with the
    // blinking cells marked
    setBlinkPreview(mode) {
        this.blinkPreview = mode;
        clearInterval(this._blinkTimer);
        this._blinkTimer = mode !== 'play' ? null : setInterval(() => {
            if (document.hidden) return;
            this.blinkHidden = !this.blinkHidden;
            this.redrawBlinkCells();
        }, BLINK_MS);
        this.blinkHidden = mode === 'off';
        this.blinkMarks = mode !== 'play';
        this._pasteImages.clear();   // drawn with the old marks
        this._pastePreviewKey = null;
        this.redrawBlinkCells();
    }

    redrawBlinkCells() {
        if (!this.ctx) return;
        for (let y = 0; y < this.canvas.height; y++) {
            const row = this.canvas.cells[y];
            for (let x = 0; x < row.length; x++) {
                if (row[x].blink && row[x].type !== 'wide-tail') this.drawCell(x, y);
            }
        }
    }

    // Make the cells in a rect blink, or stop: nothing else about them
    // changes. Cells with no ink have nothing to blink and aren't made to.
    // Returns how many changed.
    setBlink({ x1, y1, x2, y2 }, on) {
        let changed = 0;
        for (let y = y1; y <= y2; y++) {
            const row = this.canvas.cells[y];
            for (let x = x1; x <= x2; x++) {
                // A wide char blinks as a whole: its head and tail
                const hx = row[x].type === 'wide-tail' && x > 0 ? x - 1 : x, head = row[hx];
                if (!!head.blink === on || (on && cellToChar(head) === ' ')) continue;
                const tx = isWideHead(head) && hx + 1 < row.length ? hx + 1 : hx;
                this.beforeChange(hx, y, tx, y);
                head.blink = row[tx].blink = on;
                changed++;
            }
        }
        if (changed) this.updateCellRect(x1, y1, x2, y2);
        return changed;
    }

    // The cells of the selection (a subpixel one: the cells it touches), or null
    selectedCells() {
        return this.selection || (this.subpixelSelection && subpixelToCellRect(this.subpixelSelection));
    }

    // setBlink for the selection, as one undo step (blink is ink: not in
    // the paper view)
    blinkSelection(on) {
        const rect = this.selectedCells();
        if (!rect || this.editView() === 'paper') return 0;
        return this.recordEdit(on ? 'Blink on' : 'Blink off', () => this.setBlink(rect, on));
    }

    // Show or hide the grid. It is painted over the cells' outermost pixel,
    // so the content is laid out the same either way (as in a terminal) and
    // without it the cells run together as they will there.
    setShowGrid(show) {
        this.showGrid = show;
        this.redrawEverything();
    }

    // Show the canvas as in a terminal with a light or a dark background: the
    // terminal's default colours (cells with the "default" foreground or
    // background) come from .canvas or .canvas.light-terminal in style.css.
    setLightTerminal(light) {
        this.lightTerminal = light;
        this.container.classList.toggle('light-terminal', light);
        this.redrawEverything();
    }

    // Preview cells with another aspect (width / height), e.g. a terminal's
    setCellAspect(aspect) {
        this.cellAspect = aspect;
        setCellWidthForAspect(aspect);
        this.render();
        // An image being placed keeps its proportions in the new cells
        if (this.imagePaste && this.imagePaste.locked) this.setImageOptions({ cols: this.imagePaste.cols, locked: true });
    }

    // Paste empty cells as they are, or leave what is under them
    setPasteTransparent(on) {
        this.pasteTransparent = on;
        this._pastePreviewKey = null;
        if (this.pasteMode && this._lastPointerEvent) this.showPastePreview(this._lastPointerEvent);
    }

    // Show the canvas at `zoom` times its size, redrawn at that resolution
    setZoom(zoom) {
        this.zoom = zoom;
        this.render();
    }

    // Redraw the canvas, overlays and (on the next move) the paste preview,
    // e.g. after the grid or the theme changed
    redrawEverything() {
        this._pasteImages.clear();
        this._pastePreviewKey = null;
        this.drawAll();
        this.repaintOverlay();
        this.showImagePreview();
    }

    // Colours the grid is drawn with, from the page's CSS (they change with
    // the light / dark terminal setting). Read on full redraws.
    readTheme() {
        const style = getComputedStyle(this.container);
        this.theme = {
            border: style.getPropertyValue('--border').trim(),
            cellBg: style.getPropertyValue('--cell-bg').trim(),
            hiddenPaper: style.getPropertyValue('--hidden-paper').trim(),
            fg: style.color,
            overlay: {
                hover: { line: style.getPropertyValue('--overlay-hover').trim() },
                'hover-subpixel': { line: style.getPropertyValue('--overlay-hover').trim() },
                paste: { line: style.getPropertyValue('--overlay-paste').trim() },
                'image-handle': { line: style.getPropertyValue('--overlay-paste').trim(), fill: style.getPropertyValue('--overlay-handle').trim() },
                'paste-subpixel': { line: style.getPropertyValue('--overlay-paste').trim() },
                box: { line: style.getPropertyValue('--overlay-preview').trim() },
                'box-subpixel': { line: style.getPropertyValue('--overlay-preview').trim() },
                selection: { line: style.getPropertyValue('--overlay-selection').trim() },
                'subpixel-selection': { line: style.getPropertyValue('--overlay-selection').trim() }
            }
        };
    }

    drawAll() {
        if (!this.ctx) return;
        this.readTheme();
        const wide = [];
        for (let y = 0; y < this.canvas.height; y++) {
            for (let x = 0; x < this.canvas.width; x++) {
                const cell = this.canvas.cells[y][x];
                // A wide char's tail is drawn along with its head
                if (cell.type === 'wide-tail') continue;
                if (isWideHead(cell)) wide.push([x, y]);
                this.drawCell(x, y, false);
            }
        }
        if (this.gridLines().show) {
            this.drawGridLines();
            // A wide char has no grid line between its halves
            for (const [x, y] of wide) this.drawCell(x, y);
        }
    }

    // How the grid is drawn at this scale: a ring of bx x by device px over
    // each cell's outermost pixels where there are 2 or more device px per
    // CSS px, else (`thin`) one device px along each cell's top and left (and
    // the canvas's right and bottom edges), shared by neighbouring cells; not
    // at all (`show` false) once cells are too small for lines to help
    gridLines() {
        const kx = this._scaleX, ky = this._scaleY;
        return {
            show: this.showGrid && CELL_W * kx >= 4,
            thin: kx < 2 || ky < 2,
            bx: Math.max(1, Math.floor(kx)),
            by: Math.max(1, Math.floor(ky))
        };
    }

    // All the cells' grid lines at once, as one line per cell edge across the
    // whole canvas: the same pixels as drawCell's per-cell rings
    drawGridLines() {
        const ctx = this.ctx;
        const kx = this._scaleX, ky = this._scaleY;
        const { thin, bx, by } = this.gridLines();
        const cols = this.canvas.width, rows = this.canvas.height;
        const width = Math.round(cols * CELL_W * kx);
        const height = Math.round(rows * CELL_H * ky);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = this.theme.border;
        for (let x = 0; x <= cols; x++) {
            const dx = Math.round(x * CELL_W * kx);
            if (thin) {
                ctx.fillRect(x < cols ? dx : dx - 1, 0, 1, height);
                continue;
            }
            if (x > 0) ctx.fillRect(dx - bx, 0, bx, height);                // right edge of column x - 1
            if (x < cols) ctx.fillRect(dx, 0, bx, height);                  // left edge of column x
        }
        for (let y = 0; y <= rows; y++) {
            const dy = Math.round(y * CELL_H * ky);
            if (thin) {
                ctx.fillRect(0, y < rows ? dy : dy - 1, width, 1);
                continue;
            }
            if (y > 0) ctx.fillRect(0, dy - by, width, by);
            if (y < rows) ctx.fillRect(0, dy, width, by);
        }
    }

    // Font, transform and vertical text offset for a .glyph-* class. These are
    // read from the CSS (via a hidden probe element) so style.css stays the
    // one place they are defined; the symbol palette uses the same classes.
    glyphStyle(cls) {
        let style = this._glyphStyles.get(cls);
        if (style) return style;

        const probe = document.createElement('span');
        probe.className = cls;
        probe.style.cssText = 'position:absolute;visibility:hidden;display:block';
        document.body.appendChild(probe);
        // Read everything before removing the probe: a detached element's
        // computed style is empty
        const cs = getComputedStyle(probe);
        const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        const boldFont = `${cs.fontStyle} bold ${cs.fontSize} ${cs.fontFamily}`;
        const fontSize = parseFloat(cs.fontSize);
        const transform = cs.transform === 'none' ? new DOMMatrix() : new DOMMatrix(cs.transform);
        const lineHeightCss = cs.lineHeight;
        probe.remove();

        // Place the baseline as CSS layout does: the line box is centred in
        // the cell, and the leading (line height minus the primary font's
        // ascent + descent, often negative here) is split with the floor of
        // half of it above the text
        this.ctx.font = font;
        const m = this.ctx.measureText('M');
        const ascent = m.fontBoundingBoxAscent;
        const descent = m.fontBoundingBoxDescent;
        const lineHeight = lineHeightCss === 'normal' ? ascent + descent
            : lineHeightCss.endsWith('px') ? parseFloat(lineHeightCss)
            : parseFloat(lineHeightCss) * fontSize; // bare multiplier
        const baseline = -lineHeight / 2 + ascent + Math.floor((lineHeight - ascent - descent) / 2);
        style = { font, boldFont, transform, baseline };
        this._glyphStyles.set(cls, style);
        return style;
    }

    // Draw one cell on the grid canvas: the background and content over the
    // whole cell (laid out as in a terminal), then the grid lines on top. Sextants, block elements,
    // legacy diagonals/triangles and box drawing are drawn as shapes (see
    // glyph-shapes.js); everything else is a font glyph. A wide char is drawn
    // two cells wide from its head; drawing its tail draws the head.
    drawCell(x, y, gridRing = true) {
        const row = this.canvas.cells[y];
        let cell = row[x];
        if (cell.type === 'wide-tail') {
            if (x > 0 && isWideHead(row[x - 1])) {
                cell = row[--x];
            } else {
                cell = createCell(); // orphan tail (shouldn't happen): draw blank
            }
        }
        this.paintCell(cell, x, y, gridRing);
    }

    // Draw `cell` at grid position (x, y) on the current target (see
    // drawCellsImage), two cells wide if it is a wide char
    paintCell(cell, x, y, gridRing = true) {
        const ctx = this.ctx;
        const g = this.cellGeometry(x, y, isWideHead(cell) ? 2 * CELL_W : CELL_W);

        // Inverse swaps the colours as the terminal shows them. The ink view
        // hides the paper behind a neutral colour, the paper view the art;
        // they show the cell's own ink and paper, which they edit.
        let fg = cell.fg.default ? this.theme.fg : `rgb(${cell.fg.r},${cell.fg.g},${cell.fg.b})`;
        let bg = cell.bg.default ? this.theme.cellBg : `rgb(${cell.bg.r},${cell.bg.g},${cell.bg.b})`;
        if (cell.inverse && this.view === 'both') [fg, bg] = [bg, fg];
        if (this.view === 'ink') bg = this.theme.hiddenPaper;

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = bg;
        ctx.fillRect(...g.rect);

        // A blinking cell's ink comes and goes (see setBlinkPreview)
        const char = cellToChar(cell);
        if (char !== ' ' && this.view !== 'paper' && !(cell.blink && this.blinkHidden)) {
            const code = char.codePointAt(0);
            ctx.save();
            ctx.beginPath();
            ctx.rect(...g.rect);
            ctx.clip();
            ctx.fillStyle = fg;
            ctx.strokeStyle = fg;
            if (cell.type === 'block') {
                this.drawBlock(cell, g);
            } else if (hasGlyphShape(code)) {
                this.drawShape(code, g);
            } else {
                this.drawGlyph(char, g, cell.bold);
            }
            ctx.restore();
        }

        // Paused, a blinking cell has a mark in its top right corner: a
        // light triangle with a dark edge, to show on any colours
        if (cell.blink && this.blinkMarks && this.view !== 'paper') {
            const [x0, y0, w, h] = g.rect, s = Math.max(3, Math.round(Math.min(w, h) * 0.25));
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.beginPath();
            ctx.moveTo(x0 + w - s, y0);
            ctx.lineTo(x0 + w, y0);
            ctx.lineTo(x0 + w, y0 + s);
            ctx.closePath();
            ctx.fillStyle = '#fff';
            ctx.fill();
            ctx.beginPath();
            ctx.moveTo(x0 + w - s - 1, y0);
            ctx.lineTo(x0 + w, y0 + s + 1);
            ctx.lineTo(x0 + w, y0 + s);
            ctx.lineTo(x0 + w - s, y0);
            ctx.closePath();
            ctx.fillStyle = '#000';
            ctx.fill();
        }

        // Grid lines painted over the cell's outermost pixels, as gridLines
        // says (drawAll draws them for all cells at once instead)
        const grid = this.gridLines();
        if (grid.show && gridRing) {
            const [x0, y0, w, h] = g.rect;
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.fillStyle = this.theme.border;
            if (grid.thin) {
                ctx.fillRect(x0, y0, w, 1);
                ctx.fillRect(x0, y0, 1, h);
                if (x + (isWideHead(cell) ? 2 : 1) >= this.canvas.width) ctx.fillRect(x0 + w - 1, y0, 1, h);
                if (y + 1 >= this.canvas.height) ctx.fillRect(x0, y0 + h - 1, w, 1);
            } else {
                const { bx, by } = grid;
                ctx.fillRect(x0, y0, w, by);
                ctx.fillRect(x0, y0 + h - by, w, by);
                ctx.fillRect(x0, y0, bx, h);
                ctx.fillRect(x0 + w - bx, y0, bx, h);
            }
        }
    }

    // Draw cells ({ x, y, cell }, at grid positions) onto an offscreen canvas
    // covering the cell rect `bounds`, exactly as they would be drawn on the
    // grid canvas there (the same device-pixel rounding), for previews.
    // Returns { image, x, y }: the canvas and its device position. With
    // `opaque` (the cells cover all of `bounds`) text gets the same subpixel
    // antialiasing as on the opaque grid canvas; otherwise the gaps between
    // cells stay transparent.
    drawCellsImage(cells, bounds, image = document.createElement('canvas'), opaque = false) {
        const kx = this._scaleX, ky = this._scaleY;
        const x0 = Math.round(bounds.x1 * CELL_W * kx), y0 = Math.round(bounds.y1 * CELL_H * ky);
        image.width = Math.round((bounds.x2 + 1) * CELL_W * kx) - x0;
        image.height = Math.round((bounds.y2 + 1) * CELL_H * ky) - y0;
        const main = this.ctx, origin = this._origin;
        this.ctx = image.getContext('2d', { alpha: !opaque });
        this._origin = [x0, y0];
        try {
            for (const { x, y, cell } of cells) this.paintCell(cell, x, y);
        } finally {
            this.ctx = main;
            this._origin = origin;
        }
        return { image, x: x0, y: y0 };
    }

    // Where a cell (w CSS px wide) is on the canvas. X / Y map a position in
    // CSS px from the cell's top-left corner to whole device pixels: every
    // edge goes through them, so edges shared between cells and shapes line
    // up exactly and stay sharp at fractional pixel ratios. `rect` is the
    // whole cell as a device-pixel rect.
    cellGeometry(x, y, w) {
        const kx = this._scaleX;
        const ky = this._scaleY;
        const left = x * CELL_W;
        const top = y * CELL_H;
        // Device-pixel origin of the canvas being drawn on (see drawCellsImage)
        const [ox, oy] = this._origin;
        const X = (px) => Math.round((left + px) * kx) - ox;
        const Y = (py) => Math.round((top + py) * ky) - oy;
        const rect = [X(0), Y(0), X(w) - X(0), Y(CELL_H) - Y(0)];
        return { left, top, w, kx, ky, ox, oy, X, Y, rect };
    }

    // Font glyph, styled by its .glyph-* class and centred like the old DOM cells
    drawGlyph(char, g, bold = false) {
        const ctx = this.ctx;
        const style = this.glyphStyle(glyphClass(char.codePointAt(0)));
        this.ensureFontLoaded(bold ? style.boldFont : style.font, char);
        // The glyph is laid out in CSS px; CSS transforms apply around its
        // centre (transform-origin)
        ctx.setTransform(g.kx, 0, 0, g.ky, -g.ox, -g.oy);
        ctx.translate(g.left + g.w / 2, g.top + CELL_H / 2);
        // Narrower or wider cells: as a terminal font with that aspect
        ctx.scale(CELL_W / GLYPH_CELL_W, 1);
        const t = style.transform;
        ctx.transform(t.a, t.b, t.c, t.d, t.e, t.f);
        ctx.font = bold ? style.boldFont : style.font;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(char, 0, style.baseline);
    }

    // Block cells (quadrants, sextants, octants, and the block chars they
    // cover): the subpixels as rectangles on the shared subpixel edges, so
    // they exactly fill the inside and line up with hit-testing and overlays
    drawBlock(cell, g) {
        const rows = cell.subpixels.length;
        for (let row = 0; row < rows; row++) {
            for (let col = 0; col < 2; col++) {
                if (!cell.subpixels[row][col]) continue;
                const x0 = g.X(SUB_X_EDGES[col]), y0 = g.Y(subRowEdge(row, rows));
                this.ctx.fillRect(x0, y0, g.X(SUB_X_EDGES[col + 1]) - x0, g.Y(subRowEdge(row + 1, rows)) - y0);
            }
        }
    }

    // Block elements, legacy blocks/diagonals/triangles and box drawing
    drawShape(code, g) {
        const ctx = this.ctx;
        // Unit coords of the inside → CSS px in the cell. 0 and 1 map to the
        // cell's outer edges (the clip trims the border off), so shapes reach
        // the inside's edges exactly; interior halves, thirds and quarters
        // match the subpixel rows.
        const ux = (u) => u * g.w;
        const uy = (v) => v * CELL_H;

        const rects = BLOCK_SHAPES.get(code);
        if (rects) {
            for (const [x0, y0, x1, y1, shade] of rects) {
                const l = g.X(ux(x0)), t = g.Y(uy(y0));
                ctx.beginPath();
                ctx.rect(l, t, g.X(ux(x1)) - l, g.Y(uy(y1)) - t);
                this.fillShape(shade, g);
            }
            return;
        }

        const polygons = LEGACY_POLYGONS.get(code);
        if (polygons) {
            const [shade, ...polys] = polygons;
            ctx.beginPath();
            for (const poly of polys) {
                poly.forEach(([u, v], i) => {
                    const px = g.X(ux(u)), py = g.Y(uy(v));
                    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
                });
                ctx.closePath();
            }
            this.fillShape(shade, g);
            return;
        }

        const stripes = LEGACY_STRIPES.get(code);
        if (stripes) {
            // Parallelogram stripes 2 CSS px wide every 4 px across, slanted
            // to the cell's 1:2 aspect, in canvas coordinates (CSS px)
            const PERIOD = 4, WIDTH = 2;
            const y0 = g.top, y1 = g.top + CELL_H;
            const shift = (y) => stripes * y / 2; // x offset of a stripe at height y
            ctx.setTransform(g.kx, 0, 0, g.ky, -g.ox, -g.oy);
            ctx.beginPath();
            const kMin = Math.floor((g.left - Math.max(shift(y0), shift(y1))) / PERIOD) - 1;
            const kMax = Math.ceil((g.left + g.w - Math.min(shift(y0), shift(y1))) / PERIOD) + 1;
            for (let k = kMin; k <= kMax; k++) {
                const x = k * PERIOD;
                ctx.moveTo(x + shift(y0), y0);
                ctx.lineTo(x + WIDTH + shift(y0), y0);
                ctx.lineTo(x + WIDTH + shift(y1), y1);
                ctx.lineTo(x + shift(y1), y1);
                ctx.closePath();
            }
            ctx.fill();
            return;
        }

        const lines = LEGACY_LINES.get(code);
        if (lines) {
            ctx.lineWidth = Math.max(1, Math.round(2 * Math.min(g.kx, g.ky)));
            ctx.lineJoin = 'miter';
            ctx.beginPath();
            for (const line of lines) {
                line.forEach(([u, v], i) => {
                    const px = g.X(ux(u)), py = g.Y(uy(v));
                    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
                });
            }
            if (code === 0x1FBAF) { // the vertical stroke across the middle
                ctx.moveTo(g.X(ux(1 / 2)), g.Y(uy(1 / 3)));
                ctx.lineTo(g.X(ux(1 / 2)), g.Y(uy(2 / 3)));
            }
            if (code === 0x1FBAE) ctx.closePath();
            ctx.stroke();
            return;
        }

        this.drawBoxChar(code, g);
    }

    // Fill the current path solid, or with a shade's dot pattern (see
    // SHADE_PATTERNS) in the foreground colour. The pattern is anchored to
    // the canvas origin and scaled from CSS px without smoothing, so dots
    // stay crisp and line up across cells.
    fillShape(shade, g) {
        const ctx = this.ctx;
        if (!shade) {
            ctx.fill();
            return;
        }
        // Patterns are cached per context (the grid canvas, or a paste preview's)
        let patterns = this._shadePatterns.get(ctx);
        if (!patterns) this._shadePatterns.set(ctx, patterns = new Map());
        const key = shade + '|' + ctx.fillStyle;
        let pattern = patterns.get(key);
        if (!pattern) {
            const tile = document.createElement('canvas');
            tile.width = tile.height = 4;
            const tileCtx = tile.getContext('2d');
            tileCtx.fillStyle = ctx.fillStyle;
            for (let y = 0; y < 4; y++) {
                for (let x = 0; x < 4; x++) {
                    if (SHADE_PATTERNS[shade](x, y)) tileCtx.fillRect(x, y, 1, 1);
                }
            }
            pattern = ctx.createPattern(tile, 'repeat');
            patterns.set(key, pattern);
        }
        ctx.save();
        ctx.clip();
        ctx.setTransform(g.kx, 0, 0, g.ky, -g.ox, -g.oy);
        ctx.imageSmoothingEnabled = false;
        ctx.fillStyle = pattern;
        ctx.fillRect(g.left, g.top, g.w, CELL_H);
        ctx.restore();
    }

    // Box drawing (U+2500-257F): lines run from the cell centre to the edges
    // of the inside, so they join seamlessly with the next cell's lines.
    // Light lines are 2 CSS px, heavy 4, double two light lines 3 px either
    // side of the centre.
    drawBoxChar(code, g) {
        const ctx = this.ctx;
        const LIGHT = 2, HEAVY = 4, GAP = 3;
        const cx = g.w / 2, cy = CELL_H / 2;
        const thickness = (style) => style === 2 ? HEAVY : LIGHT;

        // Line from a to b along its axis, centred on c across it (CSS px in
        // the cell); the thickness is a whole number of device pixels so
        // parallel lines look the same in every cell
        const hLine = (a, b, c, t) => {
            const td = Math.max(1, Math.round(t * g.ky));
            const y0 = Math.round((g.top + c) * g.ky - td / 2) - g.oy;
            const x0 = g.X(Math.min(a, b));
            ctx.fillRect(x0, y0, g.X(Math.max(a, b)) - x0, td);
            return y0 + td / 2; // device y of the line's centre
        };
        const vLine = (a, b, c, t) => {
            const td = Math.max(1, Math.round(t * g.kx));
            const x0 = Math.round((g.left + c) * g.kx - td / 2) - g.ox;
            const y0 = g.Y(Math.min(a, b));
            ctx.fillRect(x0, y0, td, g.Y(Math.max(a, b)) - y0);
            return x0 + td / 2;
        };

        const arms = boxArms(code);
        if (arms) {
            const OPPOSITE = { up: 'down', down: 'up', left: 'right', right: 'left' };
            const half = (style) => style === 2 ? HEAVY / 2 : style === 1 ? LIGHT / 2 : 0;
            const outer = (style) => style === 3 ? GAP + LIGHT / 2 : half(style);
            for (const dir of ['up', 'down', 'left', 'right']) {
                const style = arms[dir];
                if (!style) continue;
                const horiz = dir === 'left' || dir === 'right';
                const sign = dir === 'right' || dir === 'down' ? 1 : -1;
                const along = horiz ? cx : cy;
                const across = horiz ? cy : cx;
                const edge = sign > 0 ? (horiz ? g.w : CELL_H) : 0;
                const sideA = horiz ? arms.up : arms.left;    // perpendicular arm on the - side
                const sideB = horiz ? arms.down : arms.right;  // and on the + side
                const opposite = arms[OPPOSITE[dir]];
                // Segment from `start` px past the centre (negative: reaching
                // back beyond it) out to the edge, `offset` px off-centre
                const segment = (start, offset, t) => horiz
                    ? hLine(along + sign * start, edge, across + offset, t)
                    : vLine(along + sign * start, edge, across + offset, t);

                if (style !== 3) {
                    let start = 0; // straight through, or a stub to the centre
                    if (!opposite) {
                        if (sideA === 3 && sideB === 3) start = GAP;          // stop at a double crossbar's near line
                        else if (sideA === 3 || sideB === 3) start = -outer(3); // double corner: reach its far line
                        else start = -Math.max(half(sideA), half(sideB));      // cover the joint
                    }
                    segment(start, 0, thickness(style));
                } else {
                    // Each of the two lines stops where it meets a perpendicular
                    // arm on its own side, or else wraps round the outer corner
                    for (const [side, other, offset] of [[sideA, sideB, -GAP], [sideB, sideA, GAP]]) {
                        let start = 0;
                        if (side) start = side === 3 ? GAP : half(side);
                        else if (other) start = -outer(other);
                        segment(start, offset, LIGHT);
                    }
                }
            }
            return;
        }

        const dash = BOX_DASHES.get(code);
        if (dash) {
            const [horiz, count, style] = dash;
            const len = horiz ? g.w : CELL_H;
            const gap = len / count * 0.35;
            for (let i = 0; i < count; i++) {
                const a = i * len / count + gap / 2, b = (i + 1) * len / count - gap / 2;
                if (horiz) hLine(a, b, cy, thickness(style)); else vLine(a, b, cx, thickness(style));
            }
            return;
        }

        ctx.lineWidth = Math.max(1, Math.round(LIGHT * Math.min(g.kx, g.ky)));
        const arc = BOX_ARCS.get(code);
        if (arc) {
            // Straight light lines that turn the corner along a quarter circle
            const [vDir, hDir] = arc;
            const td = Math.max(1, Math.round(LIGHT * g.ky));
            const hc = Math.round((g.top + cy) * g.ky - td / 2) + td / 2 - g.oy;
            const tdx = Math.max(1, Math.round(LIGHT * g.kx));
            const vc = Math.round((g.left + cx) * g.kx - tdx / 2) + tdx / 2 - g.ox;
            const hEnd = hDir === 'right' ? g.X(g.w) : g.X(0);
            const vEnd = vDir === 'down' ? g.Y(CELL_H) : g.Y(0);
            // As terminals draw them: a quarter circle from the centre to the edge
            const r = Math.min(Math.abs(hEnd - vc), Math.abs(vEnd - hc));
            ctx.beginPath();
            ctx.moveTo(hEnd, hc);
            ctx.arcTo(vc, hc, vc, vEnd, r);
            ctx.lineTo(vc, vEnd);
            ctx.stroke();
            return;
        }

        // ╱ ╲ ╳: diagonals corner to corner
        ctx.beginPath();
        if (code === 0x2571 || code === 0x2573) {
            ctx.moveTo(g.X(0), g.Y(CELL_H));
            ctx.lineTo(g.X(g.w), g.Y(0));
        }
        if (code === 0x2572 || code === 0x2573) {
            ctx.moveTo(g.X(0), g.Y(0));
            ctx.lineTo(g.X(g.w), g.Y(CELL_H));
        }
        ctx.stroke();
    }

    // Unlike DOM text, canvas text doesn't make the browser fetch a web font
    // (or the unicode-range subset holding a char), so ask for it; the
    // 'loadingdone' listener in setupEventListeners redraws once it arrives.
    ensureFontLoaded(font, char) {
        const key = font + char;
        if (this._requestedFonts.has(key) || !document.fonts) return;
        this._requestedFonts.add(key);
        document.fonts.load(font, char).catch(() => {});
    }

    updateCell(x, y) {
        this.updateCellRect(x, y, x, y);
    }

    // Redraw the cells in a rectangle (clipped to the canvas). An edit can
    // also change cells just outside it, by claiming or blanking the other
    // half of a wide char: one cell to the left, two to the right.
    updateCellRect(x1, y1, x2, y2) {
        if (!this.ctx) return;
        x1 = Math.max(0, x1 - 1);
        y1 = Math.max(0, y1);
        x2 = Math.min(this.canvas.width - 1, x2 + 2);
        y2 = Math.min(this.canvas.height - 1, y2);
        for (let y = y1; y <= y2; y++) {
            for (let x = x1; x <= x2; x++) this.drawCell(x, y);
        }
        // The edit may have turned the char under the text cursor or the
        // hover box wide or narrow
        if (this.textCursor) this.updateTextCursorDisplay();
        if (this._hoverEvent) this.updateHover(this._hoverEvent);
    }

    // Repaint the cells covering a rectangle given in subpixel coords
    updateSubpixelRect(r) {
        const c = subpixelToCellRect(r);
        this.updateCellRect(c.x1, c.y1, c.x2, c.y2);
    }

    // beforeChange() for the cells covering a rectangle in subpixel coords
    beforeSubpixelChange(r) {
        const c = subpixelToCellRect(r);
        this.beforeChange(c.x1, c.y1, c.x2, c.y2);
    }

    handleMouseDown(e) {
        // An image being placed takes priority over any tool
        if (this.imagePaste) {
            this.startImageDrag(e);
            return;
        }
        // Paste mode takes priority over any tool
        if (this.pasteMode) {
            // Same hit-testing as showPastePreview, so paste lands where previewed
            if (this.pastingSubpixels()) {
                const sp = this.subpixelCoordsFromEvent(e);
                if (sp) this.recordEdit('Paste', () => this.pasteAtSubpixel(sp.sx, sp.sy));
            } else if (this.clipboard) {
                const c = this.cellCoordsFromEvent(e);
                if (c) this.recordEdit('Paste', () => this.pasteAt(c.cellX, c.cellY));
            }
            return;
        }

        // Alt-click picks the colours under the pointer, with any tool
        if (e.altKey) {
            this.handlePickTool(e);
            return;
        }

        this.isDrawing = true;
        // Tools that change nothing (select, pick, text click) leave an empty
        // step, which is dropped
        this.beginStroke(this.tool.charAt(0).toUpperCase() + this.tool.slice(1));

        if (this.tool === 'pick') {
            this.handlePickTool(e);
        } else if (this.tool === 'text') {
            this.handleTextToolClick(e);
        } else if (this.isShapeTool()) {
            this.handleShapeToolDown(e);
        } else if (this.isSelectTool()) {
            this.handleSelectToolDown(e);
        } else if (this.tool === 'char') {
            this.handleCharTool(e);
        } else if (this.tool === 'hand') {
            // Moving the view (the toolbar handles the drag)
        } else if (this.tool === 'fill') {
            this.handleFillTool(e);
        } else {
            this.handleDrawTool(e);
        }
        this._lastPointerEvent = e;
        this.updateDragLabel(e);
        this.updatePointerInfo(e);
    }

    handleMouseMove(e) {
        this._lastPointerEvent = e;
        this.updateHover(e);
        this.updatePointerInfo(e);
        if (this.imagePaste) {
            // The button came up where we didn't see it: the drag is over
            if (this._imageDrag && e.buttons === 0) {
                this.handleMouseUp();
                return;
            }
            if (this._imageDrag) this.updateImageDrag(e);
            else this.updateImageCursor(e);
            this.updateDragLabel(e);
            return;
        }
        if (this.pasteMode) {
            this.showPastePreview(e);
            this.updateDragLabel(e);
            return;
        }

        if (!this.isDrawing) return;

        // The button was released where we didn't see it (e.g. outside the
        // browser window): finish the drag now
        if (e.buttons === 0) {
            this.handleMouseUp();
            return;
        }

        if (this.isSelectTool()) {
            this.handleSelectToolMove(e);
        } else if (this.isShapeTool()) {
            this.handleShapeToolMove(e);
        } else if (!this.container.contains(e.target)) {
            // Freehand tools only paint under the pointer: pause outside the
            // canvas (clamping would smear along the edge), and don't join the
            // exit and re-entry points
            this.lastPoint = null;
        } else if (this.tool === 'char') {
            this.handleCharTool(e);
        } else if (this.tool === 'draw' || this.tool === 'erase') {
            this.handleDrawTool(e);
        }
        this.updateDragLabel(e);
    }

    handleMouseUp() {
        if (this._imageDrag) {
            this._imageDrag = null;
            this.isDrawing = false;
            this.updateDragLabel(null);
            return;
        }
        // Box/line: commit on release
        if (this.dragStart) {
            if (this.tool === 'box') this.commitBox();
            else if (this.tool === 'ellipse') this.commitEllipse();
            else this.commitLine();
            this.cancelDrag();
        }
        this.selectionStart = null;
        this.subpixelSelectionStart = null;
        this.isDrawing = false;
        this.lastPoint = null;
        this.endStroke();
        this.updateDragLabel(null);
        this.updatePointerInfo(this._lastPointerEvent);
    }

    handlePickTool(e) {
        const c = this.cellCoordsFromEvent(e);
        if (!c) return;
        const row = this.canvas.cells[c.cellY];
        // A wide char's tail takes its colours from the head
        const cell = row[c.cellX].type === 'wide-tail' ? row[c.cellX - 1] : row[c.cellX];

        if (this.toolbar) {
            // An inverse cell with two exact colours: the colours it shows
            // (inverse only does something with the terminal's own)
            let { fg, bg } = cell, inverse = !!cell.inverse;
            if (inverse && !fg.default && !bg.default) {
                [fg, bg] = [bg, fg];
                inverse = false;
            }
            // Only the colour the view shows (colours first: they decide
            // whether inverse is possible)
            const view = this.editView();
            this.toolbar.setColors(view === 'paper' ? this.fgColor : fg, view === 'ink' ? this.bgColor : bg);
            if (view !== 'paper') this.toolbar.setStyle(!!cell.bold, inverse, !!cell.blink);
        }
    }

    // All pointer hit-testing uses container-relative coords: grid positions
    // follow directly from CELL_W / CELL_H, and they work for events outside
    // the canvas too.

    // Cell coords from a mouse event, clamped to canvas extents.
    // Works whether the pointer is inside the canvas or outside it.
    cellCoordsFromEvent(e) {
        if (!this.canvas) return null;
        const rect = this.container.getBoundingClientRect();
        const cellX = this.cellIndexAt((e.clientX - rect.left) / this.zoom, CELL_W, this._scaleX, this.canvas.width);
        const cellY = this.cellIndexAt((e.clientY - rect.top) / this.zoom, CELL_H, this._scaleY, this.canvas.height);
        return { cellX, cellY };
    }

    // The cell containing a position (CSS px from the canvas edge) along one
    // axis, clamped to the canvas. Decided in device pixels against the same
    // rounded cell edges drawCell uses, so the boundary pixels between cells
    // (visible when the grid is hidden) belong to the cell drawn there.
    cellIndexAt(rel, size, scale = 1, count) {
        let i = Math.floor(rel / size);
        const dev = rel * scale;
        if (dev < Math.round(i * size * scale)) i--;
        else if (dev >= Math.round((i + 1) * size * scale)) i++;
        return Math.max(0, Math.min(count - 1, i));
    }

    // Subpixel coords from a mouse event, clamped to canvas extents.
    subpixelCoordsFromEvent(e) {
        if (!this.canvas) return null;
        const rect = this.container.getBoundingClientRect();
        const relX = Math.max(0, Math.min(this.canvas.width  * CELL_W - 0.01, (e.clientX - rect.left) / this.zoom));
        const relY = Math.max(0, Math.min(this.canvas.height * CELL_H - 0.01, (e.clientY - rect.top) / this.zoom));
        const cellX = this.cellIndexAt(relX, CELL_W, this._scaleX, this.canvas.width);
        const cellY = this.cellIndexAt(relY, CELL_H, this._scaleY, this.canvas.height);
        // Compare in device pixels against the same rounded edges drawCell
        // uses, so a click lands in exactly the subpixel drawn under it
        const g = this.cellGeometry(cellX, cellY, CELL_W);
        const devX = relX * g.kx;
        const devY = relY * g.ky;
        const col = devX < g.X(SUB_X_EDGES[1]) ? 0 : 1;
        let row = 0;
        while (row < BLOCK_ROWS - 1 && devY >= g.Y(subRowEdge(row + 1, BLOCK_ROWS))) row++;
        return { sx: cellX * 2 + col, sy: cellY * BLOCK_ROWS + row, cellX, cellY };
    }

    // The cell containing subpixel (sx, sy) and the subpixel's row/col within
    // it, or null when off-canvas
    subpixelAt(sx, sy) {
        const cellX = Math.floor(sx / 2);
        const cellY = Math.floor(sy / BLOCK_ROWS);
        if (cellX < 0 || cellX >= this.canvas.width || cellY < 0 || cellY >= this.canvas.height) {
            return null;
        }
        return { cell: this.canvas.cells[cellY][cellX], cellX, cellY, row: sy % BLOCK_ROWS, col: sx % 2 };
    }

    // --- Select tools ---

    // Point under the pointer in the active select tool's units (subpixels or cells)
    selectPointFromEvent(e) {
        if (this.isSubpixelMode()) {
            const sp = this.subpixelCoordsFromEvent(e);
            return sp && { x: sp.sx, y: sp.sy };
        }
        const c = this.cellCoordsFromEvent(e);
        return c && { x: c.cellX, y: c.cellY };
    }

    handleSelectToolDown(e) {
        const p = this.selectPointFromEvent(e);
        if (!p) return;
        if (this.isSubpixelMode()) {
            this.subpixelSelectionStart = p;
        } else {
            this.selectionStart = p;
        }
        this.handleSelectToolMove(e);
    }

    handleSelectToolMove(e) {
        const subpixel = this.isSubpixelMode();
        const start = subpixel ? this.subpixelSelectionStart : this.selectionStart;
        const p = start && this.selectPointFromEvent(e);
        if (!p) return;

        if (subpixel) {
            this.subpixelSelection = normRect(start, p);
            this.updateSubpixelSelectionDisplay();
        } else {
            this.selection = normRect(start, p);
            this.updateSelectionDisplay();
        }
    }

    // --- Overlays ---

    // Show `rects` (grid coordinates, inclusive; in subpixels with
    // with `subpixel`) as the given kind of overlay, in the kind's colour (see
    // OVERLAY_ORDER and the --overlay-* CSS variables): an outline as thick
    // as the grid lines, and hairlines between the cells or subpixels in it
    // while they are big enough. A rect with `whole` is one unit (a wide
    // char). An empty list hides the overlay.
    // `images` ({ image, x, y } at device positions, from drawCellsImage) are
    // drawn under the outlines (the paste preview's content).
    setOverlay(kind, rects, subpixel = false, images = []) {
        const entry = rects.length || images.length ? { rects, subpixel, images } : null;
        const old = this._overlayRects[kind] || null;
        if (!entry && !old) return;
        this._overlayRects[kind] = entry;
        if (!this.overlayCtx) return;
        const oldDrawn = this._overlayDrawn[kind] || [];
        const drawn = entry ? this.overlayDeviceRects(kind, entry) : [];
        this._overlayDrawn[kind] = drawn;
        const withImages = images.length || (old && old.images.length);
        this.repaintOverlay(withImages
            ? [...oldDrawn, ...drawn].map(item => item.image ? [item.x, item.y, item.image.width, item.image.height] : item)
            : this.overlayChangedAreas(old, entry));
    }

    // Where an overlay kind changed from `a` to `b`, as device-pixel rects.
    // For single rects (selections, the hover box, filled box previews) only
    // the units in one but not the other change, plus the rows and columns
    // along both outlines, e.g. the new row and the old bottom row when a
    // selection grows by one.
    overlayChangedAreas(a, b) {
        const subpixel = (a || b).subpixel;
        const single = (e) => e && e.rects.length === 1 && !e.rects[0].whole && !e.images.length;
        // The rows and columns along a rect's edges, where its outline is
        // thicker than the lines inside it
        const edges = (r) => [
            { ...r, y2: r.y1 }, { ...r, y1: r.y2 }, { ...r, x2: r.x1 }, { ...r, x1: r.x2 }
        ];
        const units = single(a) && single(b)
            ? [...rectMinus(a.rects[0], b.rects[0]), ...rectMinus(b.rects[0], a.rects[0]),
                ...edges(a.rects[0]), ...edges(b.rects[0])]
            : [...(a ? a.rects : []), ...(b ? b.rects : [])];
        const edgeX = subpixel ? subpixelEdgeX : (x) => x * CELL_W;
        const edgeY = subpixel ? subpixelEdgeY : (y) => y * CELL_H;
        return units.map(r => {
            const x = Math.round(edgeX(r.x1) * this._scaleX), y = Math.round(edgeY(r.y1) * this._scaleY);
            return [x, y, Math.round(edgeX(r.x2 + 1) * this._scaleX) - x, Math.round(edgeY(r.y2 + 1) * this._scaleY) - y];
        });
    }

    // Repaint the overlay canvas within each of `areas` (device-pixel rects),
    // or all of it (after a render or context loss: rebuilds every kind)
    repaintOverlay(areas = null) {
        const ctx = this.overlayCtx;
        if (!ctx) return;
        if (!areas) {
            for (const kind of OVERLAY_ORDER) {
                const entry = this._overlayRects[kind];
                this._overlayDrawn[kind] = entry ? this.overlayDeviceRects(kind, entry) : [];
            }
            areas = [[0, 0, ctx.canvas.width, ctx.canvas.height]];
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        for (const [ax, ay, aw, ah] of areas) {
            if (aw <= 0 || ah <= 0) continue;
            ctx.save();
            ctx.beginPath();
            ctx.rect(ax, ay, aw, ah);
            ctx.clip();
            ctx.clearRect(ax, ay, aw, ah);
            for (const kind of OVERLAY_ORDER) {
                for (const item of this._overlayDrawn[kind] || []) {
                    if (item.image) {
                        ctx.drawImage(item.image, item.x, item.y);
                        continue;
                    }
                    const [x, y, w, h, colour] = item;
                    if (x >= ax + aw || y >= ay + ah || x + w <= ax || y + h <= ay) continue;
                    ctx.fillStyle = colour;
                    ctx.fillRect(x, y, w, h);
                }
            }
            ctx.restore();
        }
    }

    // The device-pixel rects [x, y, w, h, colour] that draw one overlay kind:
    // each cell's (or subpixel's) outermost device pixels, exactly as drawCell
    // draws the grid, as one line per unit edge so large selections stay
    // cheap; plus a fill under it for kinds that have one (paste)
    overlayDeviceRects(kind, { rects, subpixel, images = [] }) {
        const style = this.theme.overlay[kind];
        const kx = this._scaleX, ky = this._scaleY;
        const edgeX = subpixel ? subpixelEdgeX : (x) => x * CELL_W;
        const edgeY = subpixel ? subpixelEdgeY : (y) => y * CELL_H;
        const DX = (x) => Math.round(edgeX(x) * kx);
        const DY = (y) => Math.round(edgeY(y) * ky);
        const bx = Math.max(1, Math.floor(kx)), by = Math.max(1, Math.floor(ky)); // as the grid
        // Lines between the units inside a rect: one device px, and none
        // once the units are too small for them to help
        const unitW = (subpixel ? CELL_W / 2 : CELL_W) * kx, unitH = (subpixel ? CELL_H / BLOCK_ROWS : CELL_H) * ky;
        const inner = unitW >= 8 && unitH >= 8;
        const out = [...images];
        for (const r of rects) {
            const left = DX(r.x1), right = DX(r.x2 + 1);
            const top = DY(r.y1), bottom = DY(r.y2 + 1);
            if (style.fill) out.push([left, top, right - left, bottom - top, style.fill]);
            out.push([left, top, bx, bottom - top, style.line]);
            out.push([right - bx, top, bx, bottom - top, style.line]);
            out.push([left, top, right - left, by, style.line]);
            out.push([left, bottom - by, right - left, by, style.line]);
            // `whole`: one outline around all of it (a wide char's hover box)
            if (r.whole || !inner) continue;
            for (let x = r.x1 + 1; x <= r.x2; x++) out.push([DX(x), top, 1, bottom - top, style.line]);
            for (let y = r.y1 + 1; y <= r.y2; y++) out.push([left, DY(y), right - left, 1, style.line]);
        }
        return out;
    }

    // Outline the cell under the pointer (both halves of a wide char) so it's
    // clear which cell a tool acts on, and with the subpixel tools also the
    // subpixel a click would select or paint; hidden off the canvas and while
    // placing a paste (the paste preview shows where it goes)
    updateHover(e) {
        let rect = null, sub = null;
        if (e && this.canvas && !this.pasteMode && !this.imagePaste && this.container.contains(e.target)) {
            const c = this.cellCoordsFromEvent(e);
            const row = this.canvas.cells[c.cellY];
            let x = c.cellX;
            if (row[x].type === 'wide-tail' && x > 0) x--;
            rect = { x1: x, y1: c.cellY, x2: isWideHead(row[x]) ? x + 1 : x, y2: c.cellY, whole: true };
            if (this.usesSubpixels()) {
                const sp = this.subpixelCoordsFromEvent(e);
                sub = { x1: sp.sx, y1: sp.sy, x2: sp.sx, y2: sp.sy };
            }
        }
        this._hoverEvent = rect ? e : null;
        const same = (a, b) => (!a && !b) || (a && b && a.x1 === b.x1 && a.x2 === b.x2 && a.y1 === b.y1);
        if (!same(rect, this._hover)) {
            this._hover = rect;
            this.setOverlay('hover', rect ? [rect] : []);
        }
        if (!same(sub, this._hoverSub)) {
            this._hoverSub = sub;
            this.setOverlay('hover-subpixel', sub ? [sub] : [], true);
        }
    }

    // --- Pointer position and selection size readouts ---

    // Whether the current tool works on subpixels rather than whole cells
    usesSubpixels() {
        if (this.view === 'paper') return this.tool === 'select-subpixel';
        return this.tool === 'select-subpixel' || this.tool === 'fill' || this.subpixelShape() ||
            ((this.tool === 'draw' || this.tool === 'erase') && !this.brushCell);
    }

    isShapeTool() {
        return ['box', 'line', 'ellipse'].includes(this.tool);
    }

    // Whether the shape tool draws with subpixels (its points are then
    // subpixel coordinates): an ellipse always, a box or line with the
    // subpixel style; never in the paper view (it paints cells)
    subpixelShape() {
        return this.isShapeTool() && (this.tool === 'ellipse' || this.boxLineStyle === SUBPIXEL_STYLE) &&
            this.editView() !== 'paper';
    }

    // Size of a rect as "W×H"
    rectSizeText(r, subpixel = false) {
        return `${r.x2 - r.x1 + 1}×${r.y2 - r.y1 + 1}` + (subpixel ? ' sub' : '');
    }

    // Menu bar readout: the cell under the pointer (and the subpixel, for the
    // subpixel tools), and the selection's size if there is one. Coordinates
    // start at 0 in the top-left corner.
    updatePointerInfo(e) {
        const el = document.getElementById('cursor-pos');
        if (!el) return;
        const parts = [];
        if (e && this.canvas && this.container.contains(e.target)) {
            const c = this.cellCoordsFromEvent(e);
            parts.push(`x ${c.cellX}, y ${c.cellY}`);
            if (this.usesSubpixels()) {
                const sp = this.subpixelCoordsFromEvent(e);
                parts.push(`sub ${sp.sx}, ${sp.sy}`);
            }
        }
        if (this.isSubpixelMode() && this.subpixelSelection) {
            parts.push('sel ' + this.rectSizeText(this.subpixelSelection, true));
        } else if (this.selection) {
            parts.push('sel ' + this.rectSizeText(this.selection));
        }
        const text = parts.join('  ·  ');
        if (el.textContent !== text) el.textContent = text;
    }

    // While dragging a selection or a box, a label next to the pointer with
    // its size (cells, or subpixels for the subpixel selection)
    updateDragLabel(e) {
        let text = '';
        if (e && this._imageDrag) {
            const p = this.imagePaste;
            text = this._imageDrag.mode === 'move' ? `x ${p.x}, y ${p.y}` : `${p.cols}×${p.rows}`;
        } else if (e && this.isDrawing) {
            if (this.subpixelSelectionStart && this.subpixelSelection) {
                text = this.rectSizeText(this.subpixelSelection, true);
            } else if (this.selectionStart && this.selection) {
                text = this.rectSizeText(this.selection);
            } else if ((this.tool === 'box' || this.tool === 'ellipse') && this.dragStart && this.dragEnd) {
                text = this.rectSizeText(normRect(this.dragStart, this.dragEnd), this.subpixelShape());
            }
        }
        if (!text) {
            if (this._dragLabel) this._dragLabel.style.display = 'none';
            return;
        }
        if (!this._dragLabel) {
            this._dragLabel = document.createElement('div');
            this._dragLabel.className = 'drag-size';
            document.body.appendChild(this._dragLabel);
        }
        const label = this._dragLabel;
        label.textContent = text;
        label.style.display = 'block';
        // Above-right of the pointer, kept inside the window
        const x = Math.min(e.clientX + 14, window.innerWidth - label.offsetWidth - 4);
        const y = Math.max(4, e.clientY - label.offsetHeight - 10);
        label.style.left = x + 'px';
        label.style.top = y + 'px';
    }

    // Clip a rect to the canvas (in cells, or subpixels); null if nothing is left
    clipRect(r, subpixel = false) {
        const w = this.canvas.width * (subpixel ? 2 : 1);
        const h = this.canvas.height * (subpixel ? BLOCK_ROWS : 1);
        const c = {
            x1: Math.max(0, r.x1), y1: Math.max(0, r.y1),
            x2: Math.min(w - 1, r.x2), y2: Math.min(h - 1, r.y2)
        };
        return c.x1 <= c.x2 && c.y1 <= c.y2 ? c : null;
    }

    updateSelectionDisplay() {
        this.setOverlay('selection', this.selection ? [this.selection] : []);
        this.updatePointerInfo(this._lastPointerEvent);
        if (this.onSelection) this.onSelection();
    }

    clearSelection() {
        this.selection = null;
        this.selectionStart = null;
        this.updateSelectionDisplay();
    }

    // Subpixel selection display - outlines individual subpixels
    updateSubpixelSelectionDisplay() {
        this.setOverlay('subpixel-selection', this.subpixelSelection ? [this.subpixelSelection] : [], true);
        this.updatePointerInfo(this._lastPointerEvent);
        if (this.onSelection) this.onSelection();
    }

    clearSubpixelSelection() {
        this.subpixelSelection = null;
        this.subpixelSelectionStart = null;
        this.updateSubpixelSelectionDisplay();
    }

    // --- Copy / cut / paste ---

    async copySelection() {
        if (!this.selection) return;

        const { x1, y1, x2, y2 } = this.selection;
        this.clipboard = this.canvas.cells.slice(y1, y2 + 1)
            .map(row => structuredClone(row.slice(x1, x2 + 1)));
        this.markCopyForView(this.clipboard, this.editView());
        this.clipboardTime = Date.now();

        // Write text representation to system clipboard
        const text = this.cellsToText(this.clipboard);
        this.shareClipboard(text);
        try {
            await navigator.clipboard.writeText(text);
        } catch (err) {
            console.warn('Failed to write to system clipboard:', err);
        }
    }

    // A copy carries what its view shows: copied in the ink view its paper
    // is keep (pasting leaves the paper there), in the paper view it is
    // paperOnly (pasting changes only the paper there)
    markCopyForView(cells, view) {
        for (const row of cells) {
            for (const cell of row) {
                if (!cell) continue;
                if (view === 'ink') cell.bg = keepColor('bg');
                if (view === 'paper') cell.paperOnly = true;
            }
        }
    }

    // The editor's other tabs get the copy too, with its colours (as ANSI
    // text, and its size), through the browser's storage; a paste whose
    // system clipboard text matches uses it (see sharedClipboard)
    shareClipboard(text) {
        const height = this.clipboard.length, width = this.clipboard[0].length;
        try {
            localStorage.setItem(SHARED_CLIPBOARD_KEY, JSON.stringify({
                text, width, height, view: this.editView(), time: this.clipboardTime,
                ansi: canvasToANSI({ width, height, cells: this.clipboard })
            }));
        } catch (e) {
            // Not shared (storage full?): other tabs paste plain text, not
            // an older copy that happens to have the same text
            try { localStorage.removeItem(SHARED_CLIPBOARD_KEY); } catch (e2) { /* nothing to remove */ }
        }
    }

    // The copy another tab shared, if `text` is its text: { cells, time }
    sharedClipboard(text) {
        try {
            const shared = JSON.parse(localStorage.getItem(SHARED_CLIPBOARD_KEY));
            if (!shared || shared.text !== text) return null;
            const canvas = parseANSIText(shared.ansi);
            resizeCanvas(canvas, shared.width, shared.height);
            this.markCopyForView(canvas.cells, shared.view);
            return { cells: canvas.cells, time: shared.time || 0 };
        } catch (e) {
            return null;
        }
    }

    cutSelection() {
        if (!this.selection) return;

        this.copySelection();

        this.clearCells(this.selection);
        this.clearSelection();
    }

    // Empty the cells in a rect: in the paper view only their paper, in the
    // ink view all but it
    clearCells({ x1, y1, x2, y2 }) {
        const view = this.editView();
        this.beforeChange(x1, y1, x2, y2);
        for (let y = y1; y <= y2; y++) {
            for (let x = x1; x <= x2; x++) {
                const bg = this.canvas.cells[y][x].bg;
                if (view === 'paper') {
                    this.setPaper(x, y, defaultBG());
                    continue;
                }
                detachWide(this.canvas.cells, x, y);
                this.canvas.cells[y][x] = createCell();
                if (view === 'ink') this.canvas.cells[y][x].bg = bg;
            }
        }
        this.updateCellRect(x1, y1, x2, y2);
    }

    pasteAt(x, y) {
        if (!this.clipboard || this.clipboard.length === 0) return;

        // One column extra for the tail of a wide char at the right edge
        const maxWidth = Math.max(...this.clipboard.map(row => row.length));
        this.beforeChange(x, y, x + maxWidth, y + this.clipboard.length - 1);
        const view = this.editView();
        this.clipboard.forEach((row, dy) => {
            row.forEach((copied, dx) => {
                const cell = this.pasteCell(copied);
                // Transparent (image paste), or a wide char's tail that was
                // already placed along with its head (the paper view takes
                // every cell's paper)
                if (!cell || (view !== 'paper' && !cell.paperOnly && cell.type === 'wide-tail' && dx > 0 && isWideHead(row[dx - 1]))) return;
                const tx = x + dx;
                const ty = y + dy;
                if (tx >= 0 && tx < this.canvas.width && ty >= 0 && ty < this.canvas.height) {
                    // The paper view pastes only paper, the ink view all but it
                    if (view === 'paper' || cell.paperOnly) {
                        if (!cell.bg.keep) this.setPaper(tx, ty, cell.bg);
                    }
                    else {
                        placeCell(this.canvas.cells, tx, ty, view === 'ink' ? { ...cell, bg: keepColor('bg') } : cell);
                    }
                }
            });
        });
        this.updateCellRect(x, y, x + maxWidth - 1, y + this.clipboard.length - 1);

        this.pasteMode = false;
        this.clearPastePreview();
    }

    // Paste preview: the content as it will look once pasted at the pointer,
    // with a box in the paste colour around it (and the grid inside it when
    // the grid is shown, as the cells are drawn just like on the canvas)
    showPastePreview(e) {
        // Subpixel mode paste preview
        if (this.pastingSubpixels()) {
            const sp = this.subpixelCoordsFromEvent(e);
            if (!sp) return;

            // Skip when the pointer hasn't moved to a new subpixel
            const key = `s${sp.sx},${sp.sy}`;
            if (key === this._pastePreviewKey) return;
            this._pastePreviewKey = key;

            const r = this.clipRect({
                x1: sp.sx, y1: sp.sy,
                x2: sp.sx + this.subpixelClipboard[0].length - 1,
                y2: sp.sy + this.subpixelClipboard.length - 1
            }, true);
            if (!r) {
                this.setOverlay('paste-subpixel', [], true);
                return;
            }
            this._subpixelPasteImage = this._subpixelPasteImage || document.createElement('canvas');
            const image = this.drawCellsImage(this.subpixelPasteResult(sp.sx, sp.sy, r), subpixelToCellRect(r), this._subpixelPasteImage, true);
            this.setOverlay('paste-subpixel', [{ ...r, whole: true }], true, [image]);
            return;
        }

        // Cell-level paste preview
        if (!this.clipboard || this.clipboard.length === 0) return;

        const c = this.cellCoordsFromEvent(e);
        if (!c) return;

        const key = `c${c.cellX},${c.cellY}`;
        if (key === this._pastePreviewKey) return;
        this._pastePreviewKey = key;

        const width = Math.max(...this.clipboard.map(row => row.length));
        const box = this.clipRect({
            x1: c.cellX, y1: c.cellY,
            x2: c.cellX + width - 1, y2: c.cellY + this.clipboard.length - 1
        });
        this.setOverlay('paste', box ? [{ ...box, whole: true }] : [], false,
            box ? [this.pastePreviewImage(c.cellX, c.cellY)] : []);
    }

    // The clipboard drawn as it pastes at cell (x, y). Drawing depends only
    // on where (x, y) falls between device pixels, so images are cached per
    // rounding phase and moved by whole device pixels: moving a big paste
    // preview is just an image copy.
    pastePreviewImage(x, y, clipboard = this.clipboard) {
        if (this._pasteImagesFor !== clipboard || this._pasteImagesTransparent !== this.pasteTransparent) {
            this._pasteImages.clear();
            this._pasteImagesFor = clipboard;
            this._pasteImagesTransparent = this.pasteTransparent;
            // Keep colours show the canvas's, which differ from place to place
            this._pasteKeeps = this.pasteTransparent ||
                clipboard.some(row => row.some(c => c && (c.fg.keep || c.bg.keep || c.paperOnly)));
        }
        const fx = x * CELL_W * this._scaleX, fy = y * CELL_H * this._scaleY;
        const key = Math.round((fx - Math.floor(fx)) * 1000) + ',' + Math.round((fy - Math.floor(fy)) * 1000);
        let cached = this._pasteKeeps ? null : this._pasteImages.get(key);
        if (!cached) {
            // As pasteAt places them: a wide char's tail goes with its head,
            // a tail without its head becomes a blank cell, and keep colours
            // are the ones there
            const cells = [];
            let skipped = false;
            clipboard.forEach((row, dy) => row.forEach((copied, dx) => {
                const cell = this.pasteCell(copied);
                if (copied && !cell) { skipped = true; return; }   // shows what is there
                if (!cell || (cell.type === 'wide-tail' && dx > 0 && isWideHead(row[dx - 1]))) return;
                let placed = cell.type === 'wide-tail' ? { ...cell, type: 'block' } : cell;
                if (placed !== cell) clearCell(placed);
                const under = this.canvas.cells[y + dy] && this.canvas.cells[y + dy][x + dx];
                if (under && cell.paperOnly) {
                    placed = under.type === 'wide-tail' ? { ...under, type: 'block', bg: cell.bg } : { ...under, bg: cell.bg };
                } else if (under && (cell.fg.keep || cell.bg.keep)) {
                    placed = { ...placed, fg: cell.fg.keep ? under.fg : cell.fg, bg: cell.bg.keep ? under.bg : cell.bg };
                }
                cells.push({ x: x + dx, y: y + dy, cell: placed });
            }));
            const width = Math.max(...clipboard.map(row => row.length));
            // Not ragged pasted text, nor an image with transparent cells
            const rectangular = !skipped && clipboard.every(row => row.length === width && row.every(Boolean));
            cached = this.drawCellsImage(cells, { x1: x, y1: y, x2: x + width - 1, y2: y + clipboard.length - 1 },
                undefined, rectangular);
            if (!this._pasteKeeps) this._pasteImages.set(key, cached);
        }
        return { image: cached.image, x: Math.round(fx), y: Math.round(fy) };
    }

    // The cells covering subpixel rect r as they will look after pasting the
    // subpixel clipboard at (sx, sy): copies of the canvas cells with the
    // clipboard's subpixels and colours applied, as pasteAtSubpixel does
    subpixelPasteResult(sx, sy, r) {
        const cells = new Map();
        for (let py = r.y1; py <= r.y2; py++) {
            for (let px = r.x1; px <= r.x2; px++) {
                const sp = this.subpixelAt(px, py);
                if (!sp) continue;
                const key = sp.cellX + ',' + sp.cellY;
                let cell = cells.get(key);
                if (!cell) {
                    cell = structuredClone(sp.cell);
                    cells.set(key, cell);
                }
                const data = this.subpixelClipboard[py - sy][px - sx];
                // Painting over half of a wide char blanks it (not where a
                // transparent paste leaves it), as pasteAtSubpixel does
                if ((cell.type === 'wide-tail' || isWideHead(cell)) && this.pasteSubpixel(data) && this.editView() !== 'paper') {
                    clearCell(cell);
                }
                this.applySubpixelData(cell, sp.row, sp.col, data);
            }
        }
        return [...cells].map(([key, cell]) => {
            const [x, y] = key.split(',').map(Number);
            return { x, y, cell };
        });
    }

    clearPastePreview() {
        this._pastePreviewKey = null;
        this.updateDragLabel(null);
        this.setOverlay('paste', []);
        this.setOverlay('paste-subpixel', [], true);
        // An image being placed stays (an AI operation's paste ends here too)
        this.showImagePreview();
    }

    // Convert a 2D cell array to a multiline text string
    cellsToText(cells) {
        const lines = cells.map(row => row.map(cell => cell ? cellToChar(cell) : ' ').join('').replace(/\s+$/, ''));
        while (lines.length > 0 && lines[lines.length - 1] === '') {
            lines.pop();
        }
        return lines.join('\n');
    }

    // Handle paste of the system clipboard's text (read here if not given),
    // falling back to the internal clipboard
    async handlePaste(systemText) {
        this.endImagePaste();   // pasting something else ends placing an image
        // Subpixel paste stays internal-only
        if (this.isSubpixelMode()) {
            if (this.subpixelClipboard) this.pasteMode = true;
            return;
        }
        if (systemText === undefined) {
            try {
                systemText = await navigator.clipboard.readText();
            } catch (err) {
                console.warn('Failed to read system clipboard:', err);
            }
        }

        // The system clipboard's text as this tab's last copy, or another
        // tab's (shared): paste that copy, colours and all. Copies differing
        // only in colours have the same text, so the newer one wins.
        const own = systemText && this.clipboard && systemText === this.cellsToText(this.clipboard);
        const shared = systemText && this.sharedClipboard(systemText);
        if (shared && (!own || shared.time > (this.clipboardTime || 0))) {
            this.clipboard = shared.cells;
            this.clipboardTime = shared.time;
            this.pasteMode = true;
            return;
        }
        if (own) {
            this.pasteMode = true;
            return;
        }

        // System clipboard has different/new content — parse it into cells:
        // ANSI art with its colours, plain text in the current ones
        if (systemText && systemText.trim().length > 0) {
            const cells = systemText.includes('\x1b[')
                ? ansiTextToRows(systemText)
                : parseTextToCells(systemText, this.fgColor, this.bgColor, this.bold, this.inverse);
            if (cells.length > 0) {
                this.clipboard = cells;
                this.pasteMode = true;
                return;
            }
        }

        // Fall back to internal clipboard
        if (this.clipboard) {
            this.pasteMode = true;
        }
    }

    // --- Image paste ---
    //
    // A bitmap image (pasted, dropped or imported) floats over the canvas,
    // converted to cells (see image-import.js), until it is placed (Enter,
    // or Place in the inspector) as one undo step, or cancelled (Esc). Drag
    // to move it, the bottom-right cell's handle or the wheel to resize it,
    // and the inspector's Image panel (see onImagePaste) for its options;
    // every change converts it again. Cropping (p.cropping, see
    // setImageCropping), a drag at its edges cuts them away (p.crop), with
    // the whole image shown faded around it.

    async startImagePaste(blob, at = null) {
        let image;
        try {
            image = await createImageBitmap(blob);
        } catch (err) {
            alert('Could not read the image: ' + err.message);
            return;
        }
        this.endImagePaste();
        this.clearTextCursor(); // its typing would take the image's keys
        this.pasteMode = false;
        this.clearPastePreview();
        // As large as fits the selection (and at it) or the canvas
        const area = this.selection || { x1: 0, y1: 0, x2: this.canvas.width - 1, y2: this.canvas.height - 1 };
        const cols = fitImageCols(image, this.cellAspect, area.x2 - area.x1 + 1, area.y2 - area.y1 + 1);
        const rows = imageRows(image, cols, this.cellAspect);
        this.imagePaste = {
            image, cols, rows, locked: true, x: 0, y: 0,
            crop: FULL_CROP, cropping: false,
            mono: false, strength: 1,
            brightness: 0, contrast: 0, midtones: 0, invert: false
        };
        this.moveImageTo(this.selection ? { x: area.x1, y: area.y1 } : this.imageStartPosition(at, cols, rows));
        this._wheel = 0;
        this.updateImagePaste();
    }

    // Where a new image goes: its top-left at the drop point, or centred in
    // the part of the canvas in view
    imageStartPosition(at, cols, rows) {
        // All of it on the canvas where it fits
        const fit = (v, size, count) => Math.max(0, Math.min(v, count - size));
        if (at && this.container.contains(at.target)) {
            const c = this.cellCoordsFromEvent(at);
            return { x: fit(c.cellX, cols, this.canvas.width), y: fit(c.cellY, rows, this.canvas.height) };
        }
        const view = (this.container.closest('.canvas-scroll') || this.container).getBoundingClientRect();
        const box = this.container.getBoundingClientRect();
        const left = Math.max(view.left, box.left), right = Math.min(view.right, box.right);
        const top = Math.max(view.top, box.top), bottom = Math.min(view.bottom, box.bottom);
        const c = this.cellCoordsFromEvent({ clientX: (left + right) / 2, clientY: (top + bottom) / 2 });
        return {
            x: fit(c.cellX - Math.floor(cols / 2), cols, this.canvas.width),
            y: fit(c.cellY - Math.floor(rows / 2), rows, this.canvas.height)
        };
    }

    // Keep at least one cell of the image on the canvas
    moveImageTo({ x, y }) {
        const p = this.imagePaste;
        p.x = Math.min(this.canvas.width - 1, Math.max(1 - p.cols, x));
        p.y = Math.min(this.canvas.height - 1, Math.max(1 - p.rows, y));
    }

    // Free the image once it is placed or cancelled (placed, its cells stay
    // on the clipboard, to paste again as they are)
    endImagePaste() {
        if (!this.imagePaste) return;
        this.imagePaste.image.close();
        this.imagePaste = null;
        this._imageDrag = null;
        this.container.classList.remove('image-move', 'image-resize', 'image-crop');
        this.setOverlay('paste', []);
        this.setOverlay('image-crop', []);
        this.setOverlay('image-handle', []);
        if (this.onImagePaste) this.onImagePaste(null);
    }

    placeImage() {
        const p = this.imagePaste;
        if (!p) return;
        this.clipboard = p.cells;
        this.recordEdit('Paste image', () => this.pasteAt(p.x, p.y));
        this.endImagePaste();
    }

    // Whether an image is being placed
    isImagePaste() {
        return !!this.imagePaste;
    }

    // Whether a subpixel paste is being placed
    pastingSubpixels() {
        return this.isSubpixelMode() && !!this.subpixelClipboard && !this.isImagePaste();
    }

    imageRect() {
        const p = this.imagePaste;
        return { x1: p.x, y1: p.y, x2: p.x + p.cols - 1, y2: p.y + p.rows - 1 };
    }

    // Convert the image again (after a change of size or options) and show it
    updateImagePaste() {
        const p = this.imagePaste;
        // The ink view draws it in the ink alone over the paper there, the
        // paper view gives each cell's paper the image's colour
        const view = this.editView();
        p.cells = imageToCells(p.image, p.cols, p.rows, {
            mono: p.mono || view === 'ink', paperOnly: view === 'paper',
            fg: this.fgColor, bg: view === 'ink' ? keepColor('bg') : this.bgColor,
            strength: p.strength, blockRows: BLOCK_ROWS, crop: p.crop,
            brightness: p.brightness, contrast: p.contrast, midtones: p.midtones, invert: p.invert
        });
        this.showImagePreview();
        if (this.onImagePaste) this.onImagePaste(p);
    }

    // Convert on the next frame (many changes may come before it: a wheel
    // turn, a slider drag)
    scheduleImageUpdate() {
        if (this._imageFrame) return;
        this._imageFrame = requestAnimationFrame(() => {
            this._imageFrame = null;
            if (this.imagePaste) this.updateImagePaste();
        });
    }

    // The image as it will be placed, outlined, with a handle on its
    // bottom-right cell
    showImagePreview() {
        const p = this.imagePaste;
        if (!p || !p.cells) return;
        const r = this.imageRect();
        const box = this.clipRect(r);
        this.setOverlay('paste', box ? [{ ...box, whole: true }] : [], false,
            box ? [this.pastePreviewImage(p.x, p.y, p.cells)] : []);
        const h = this.imageHandle();
        const handle = h && this.clipRect({ x1: h.x, y1: h.y, x2: h.x, y2: h.y });
        this.setOverlay('image-handle', handle ? [{ ...handle, whole: true }] : []);
        this.setOverlay('image-crop', [], false, p.cropping ? [this.fadedImage()] : []);
    }

    // The whole image's place in cells, at the scale its cropped part has
    imageExtent() {
        const p = this.imagePaste, c = p.crop;
        const cols = p.cols / (c.x2 - c.x1), rows = p.rows / (c.y2 - c.y1);
        return { x: p.x - c.x1 * cols, y: p.y - c.y1 * rows, cols, rows };
    }

    // The whole image, faded, over the canvas (in device pixels), to show
    // what cropping cuts away
    fadedImage() {
        const p = this.imagePaste, e = this.imageExtent();
        const sx = CELL_W * this._scaleX, sy = CELL_H * this._scaleY;
        const x0 = Math.max(0, Math.round(e.x * sx)), y0 = Math.max(0, Math.round(e.y * sy));
        const x1 = Math.min(Math.round(this.canvas.width * sx), Math.round((e.x + e.cols) * sx));
        const y1 = Math.min(Math.round(this.canvas.height * sy), Math.round((e.y + e.rows) * sy));
        const key = [x0, y0, x1, y1, e.cols, e.rows].join();
        if (this._faded?.key !== key) {
            const image = document.createElement('canvas');
            image.width = Math.max(1, x1 - x0);
            image.height = Math.max(1, y1 - y0);
            const ctx = image.getContext('2d');
            ctx.globalAlpha = 0.35;
            ctx.drawImage(p.image, Math.round(e.x * sx) - x0, Math.round(e.y * sy) - y0, e.cols * sx, e.rows * sy);
            this._faded = { key, image, x: x0, y: y0 };
        }
        return this._faded;
    }

    // Start or stop cropping (dragging the image's edges cuts them away)
    setImageCropping(on) {
        const p = this.imagePaste;
        if (!p) return;
        p.cropping = on;
        this._imageDrag = null;
        this.showImagePreview();
        if (this.onImagePaste) this.onImagePaste(p);
    }

    // The whole image again, at the scale its cropped part has
    resetImageCrop() {
        const p = this.imagePaste;
        if (!p) return;
        const e = this.imageExtent();
        Object.assign(p, {
            crop: FULL_CROP, x: Math.round(e.x) || 0, y: Math.round(e.y) || 0,
            cols: Math.min(500, Math.max(1, Math.round(e.cols))), rows: Math.min(200, Math.max(1, Math.round(e.rows)))
        });
        this.moveImageTo(p);
        this.scheduleImageUpdate();
    }

    // Change image options ({ cols, rows, locked, mono, strength,
    // brightness, contrast, midtones, invert }). Locked, a new width sets the
    // height to keep the image's proportions, and a new height the width.
    setImageOptions(changes) {
        const p = this.imagePaste;
        if (!p) return;
        const before = JSON.stringify({ ...p, image: 0, cells: 0 });
        Object.assign(p, changes);
        const clamp = (v, max) => Math.min(max, Math.max(1, Math.round(v)));
        if (p.locked) {
            // Width and height together, as large as asked within the limits
            const size = croppedSize(p.image, p.crop);
            const colsPerRow = size.width / (size.height * this.cellAspect);
            let cols = 'rows' in changes && !('cols' in changes) ? p.rows * colsPerRow : p.cols;
            cols = Math.min(cols, 500, 200 * colsPerRow);
            p.cols = clamp(cols, 500);
            p.rows = clamp(imageRows(size, p.cols, this.cellAspect), 200);
        } else {
            p.cols = clamp(p.cols, 500);
            p.rows = clamp(p.rows, 200);
        }
        if (JSON.stringify({ ...p, image: 0, cells: 0 }) !== before) this.scheduleImageUpdate();
        else if (this.onImagePaste) this.onImagePaste(p);   // fields the user typed past a limit show it again
    }

    // Grow (dir 1) or shrink (-1) the image by about a tenth, or by one
    // column when `fine`
    resizeImagePaste(dir, fine) {
        const p = this.imagePaste;
        const step = fine ? 1 : Math.max(1, Math.round(p.cols / 10));
        const cols = Math.min(500, Math.max(1, p.cols + dir * step));
        if (cols === p.cols) return;
        this.setImageOptions({ cols, ...(p.locked ? {} : { rows: Math.max(1, Math.round(p.rows * cols / p.cols)) }) });
    }

    // The resize handle: the image's bottom-right cell, or the cell nearest
    // it on the canvas when that corner is off it; none on a 1x1 image,
    // which is dragged to move it
    imageHandle() {
        const p = this.imagePaste, r = this.imageRect();
        if (p.cropping || (p.cols === 1 && p.rows === 1)) return null;
        return { x: Math.min(r.x2, this.canvas.width - 1), y: Math.min(r.y2, this.canvas.height - 1) };
    }

    onImageHandle(c) {
        const h = this.imageHandle();
        return !!h && c.cellX === h.x && c.cellY === h.y;
    }

    // Image dragging: from its handle resizes, from anywhere else moves it;
    // cropping, from its edge cells (or past them) crops that side
    startImageDrag(e) {
        const p = this.imagePaste;
        const c = this.cellCoordsFromEvent(e);
        const sides = p.cropping ? this.cropSides(c) : null;
        this._imageDrag = {
            mode: sides ? 'crop' : this.onImageHandle(c) ? 'resize' : 'move', sides,
            from: c, x: p.x, y: p.y, cols: p.cols, rows: p.rows, extent: this.imageExtent()
        };
        this.isDrawing = true;
    }

    // The sides a crop drag from cell c moves: those whose edge cell it is
    // on or past (null: inside, which moves the image)
    cropSides(c) {
        const r = this.imageRect();
        const s = { left: c.cellX <= r.x1, right: c.cellX >= r.x2, top: c.cellY <= r.y1, bottom: c.cellY >= r.y2 };
        // A thin image's edge cell is both sides: the one nearer the pointer
        if (s.left && s.right) s[c.cellX < r.x1 ? 'right' : 'left'] = c.cellX > r.x2;
        if (s.top && s.bottom) s[c.cellY < r.y1 ? 'bottom' : 'top'] = c.cellY > r.y2;
        return s.left || s.right || s.top || s.bottom ? s : null;
    }

    // Crop to the pointer: the moved sides go to its cell, within the whole
    // image and at least a cell from the other side
    updateImageCrop(c) {
        const d = this._imageDrag, p = this.imagePaste, e = d.extent;
        const span = (sides, at, from, size, lo, hi, all) => {
            const min = Math.ceil(lo - 1e-9), max = Math.floor(hi + 1e-9);
            let a = from, b = from + size;
            if (sides[0]) a = Math.max(min, Math.min(b - 1, at));
            if (sides[1]) b = Math.min(max, Math.max(a + 1, at + 1));
            // (an edge at the image's own snaps to it, past rounding)
            const frac = (v) => { const f = (v - lo) / all; return f < 1e-6 ? 0 : f > 1 - 1e-6 ? 1 : f; };
            return [a, b, frac(a), frac(b)];
        };
        const [x1, x2, cx1, cx2] = span([d.sides.left, d.sides.right], c.cellX, d.x, d.cols, e.x, e.x + e.cols, e.cols);
        const [y1, y2, cy1, cy2] = span([d.sides.top, d.sides.bottom], c.cellY, d.y, d.rows, e.y, e.y + e.rows, e.rows);
        const crop = {
            x1: d.sides.left ? cx1 : p.crop.x1, x2: d.sides.right ? cx2 : p.crop.x2,
            y1: d.sides.top ? cy1 : p.crop.y1, y2: d.sides.bottom ? cy2 : p.crop.y2
        };
        if (x1 === p.x && y1 === p.y && x2 - x1 === p.cols && y2 - y1 === p.rows) return;
        Object.assign(p, { crop, x: x1, y: y1, cols: x2 - x1, rows: y2 - y1 });
        this.scheduleImageUpdate();
    }

    updateImageDrag(e) {
        const d = this._imageDrag, p = this.imagePaste;
        const c = this.cellCoordsFromEvent(e);
        const dx = c.cellX - d.from.cellX, dy = c.cellY - d.from.cellY;
        if (d.mode === 'crop') {
            this.updateImageCrop(c);
        } else if (d.mode === 'move') {
            this.moveImageTo({ x: d.x + dx, y: d.y + dy });
            this.showImagePreview();
            if (this.onImagePaste) this.onImagePaste(p);
        } else {
            this.setImageOptions(p.locked ? { cols: d.cols + dx } : { cols: d.cols + dx, rows: d.rows + dy });
        }
    }

    // The pointer shows what a drag on the image does
    updateImageCursor(e) {
        const c = this.cellCoordsFromEvent(e), inside = this.container.contains(e.target);
        const onHandle = this.onImageHandle(c) && inside;
        const crop = this.imagePaste.cropping && inside && !!this.cropSides(c);
        this.container.classList.toggle('image-resize', onHandle);
        this.container.classList.toggle('image-crop', crop);
        this.container.classList.toggle('image-move', !onHandle && !crop);
    }

    // Subpixel value and cell colours at subpixel coordinates
    getSubpixelDataAt(sx, sy) {
        const sp = this.subpixelAt(sx, sy);
        if (!sp) return { filled: false, fg: null, bg: null };
        const { cell, row, col } = sp;
        return {
            // Extended chars have no subpixels; other resolutions read at this one
            filled: cellSubpixelAt(cell, row, col, BLOCK_ROWS),
            fg: { ...cell.fg },
            bg: { ...cell.bg },
            bold: !!cell.bold,
            inverse: !!cell.inverse,
            blink: !!cell.blink
        };
    }

    // Subpixel-level copy: extracts raw subpixel values and colors from subpixel selection
    copySelectionSubpixel() {
        if (!this.subpixelSelection) return;

        const { x1, y1, x2, y2 } = this.subpixelSelection;
        const data = [];
        for (let sy = y1; sy <= y2; sy++) {
            const row = [];
            for (let sx = x1; sx <= x2; sx++) {
                const data = this.getSubpixelDataAt(sx, sy);
                // As for cells (markCopyForView): only what the view shows
                if (this.editView() === 'ink') data.bg = null;
                if (this.editView() === 'paper') data.paperOnly = true;
                row.push(data);
            }
            data.push(row);
        }
        this.subpixelCopy = { rows: BLOCK_ROWS, data };
    }

    // Subpixel-level cut: copy subpixels then clear source
    cutSelectionSubpixel() {
        if (!this.subpixelSelection) return;

        this.copySelectionSubpixel();

        const r = this.subpixelSelection;
        this.beforeSubpixelChange(r);
        for (let sy = r.y1; sy <= r.y2; sy++) {
            for (let sx = r.x1; sx <= r.x2; sx++) {
                const sp = this.subpixelAt(sx, sy);
                if (!sp) continue;
                if (this.editView() === 'paper') {
                    sp.cell.bg = defaultBG();
                    continue;
                }
                detachWide(this.canvas.cells, sp.cellX, sp.cellY);
                setCellSubpixel(sp.cell, sp.row, sp.col, false, BLOCK_ROWS);
            }
        }
        this.updateSubpixelRect(r);
        this.clearSubpixelSelection();
    }

    // Give a cell's subpixel (row, col) the subpixel clipboard's `data`: in
    // the paper view only its paper, in the ink view all but its paper
    applySubpixelData(cell, row, col, copied) {
        const data = this.pasteSubpixel(copied);
        if (!data) return;   // transparent: what is there stays
        const view = this.editView();
        if (view !== 'paper' && !data.paperOnly) {
            setCellSubpixel(cell, row, col, data.filled, BLOCK_ROWS);
            if (data.fg) Object.assign(cell, { fg: { ...data.fg }, bold: data.bold, inverse: data.inverse });
            // A lit subpixel brings its blink; an unlit one has none to bring
            if (data.fg && data.filled) cell.blink = !!data.blink;
        }
        if (view !== 'ink' && data.bg) cell.bg = { ...data.bg };
    }

    // Subpixel-level paste at subpixel coordinates
    pasteAtSubpixel(sx, sy) {
        if (!this.subpixelClipboard || this.subpixelClipboard.length === 0) return;

        const r = {
            x1: sx, y1: sy,
            x2: sx + this.subpixelClipboard[0].length - 1,
            y2: sy + this.subpixelClipboard.length - 1
        };
        this.beforeSubpixelChange(r);
        this.subpixelClipboard.forEach((row, dy) => {
            row.forEach((data, dx) => {
                const sp = this.subpixelAt(sx + dx, sy + dy);
                if (!sp || !this.pasteSubpixel(data)) return;
                // Painting over half of a wide char blanks it
                if (this.editView() !== 'paper') detachWide(this.canvas.cells, sp.cellX, sp.cellY);
                this.applySubpixelData(sp.cell, sp.row, sp.col, data);
            });
        });

        this.updateSubpixelRect(r);
        this.pasteMode = false;
        this.clearPastePreview();
    }

    // --- Draw / erase / char tools ---

    // Freehand strokes: mouse events arrive at most about once per frame, so a
    // fast stroke jumps several subpixels (or cells) between two of them.
    // Fill in the straight line from the previous point so there are no gaps.
    strokeTo(x, y, paint) {
        const from = this.lastPoint;
        this.lastPoint = { x, y };
        if (from && from.x === x && from.y === y) return;
        const points = from ? linePoints(from.x, from.y, x, y).slice(1) : [{ x, y }];
        for (const p of points) paint(p.x, p.y);
    }

    handleDrawTool(e) {
        if (this.editView() === 'paper') {
            const c = this.cellCoordsFromEvent(e);
            if (c) this.strokeTo(c.cellX, c.cellY, (x, y) => this.paintPaper([{ x, y }], this.tool === 'erase'));
            return;
        }
        const p = this.subpixelCoordsFromEvent(e);
        if (!p) return;

        // Repaint each touched cell once, after all its subpixels are set
        const changed = new Map();
        const paint = (sx, sy) => {
            const sp = this.paintSubpixel(sx, sy, this.tool === 'draw');
            if (sp) changed.set(`${sp.cellX},${sp.cellY}`, sp);
        };
        if (this.brushCell) {
            // All the subpixels of each cell along the stroke
            this.strokeTo(p.cellX, p.cellY, (x, y) => {
                for (let sy = y * BLOCK_ROWS; sy < (y + 1) * BLOCK_ROWS; sy++) {
                    for (let sx = x * 2; sx < x * 2 + 2; sx++) paint(sx, sy);
                }
            });
        } else {
            this.strokeTo(p.sx, p.sy, paint);
        }
        for (const { cellX, cellY } of changed.values()) this.updateCell(cellX, cellY);
    }

    // Set (draw) or clear (erase) one subpixel; returns its subpixelAt() info
    // if anything changed. Drawing gives the cell the current colours; erasing
    // gives it the current background (with "Def", the terminal's own) and
    // keeps the foreground of its remaining subpixels.
    paintSubpixel(sx, sy, filled) {
        const sp = this.subpixelAt(sx, sy);
        const { cell, cellX, cellY, row, col } = sp;

        // Nothing to do if the subpixel and the colours it sets already match
        const paper = this.paperColor();
        const inverse = filled && this.blockInverse();
        if (cell.type === 'block' && cellSubpixelAt(cell, row, col, BLOCK_ROWS) === filled && colorKeeps(cell.bg, paper) &&
            (!filled || (colorKeeps(cell.fg, this.inkColor()) && !!cell.blink === this.blink)) && !cell.bold && !!cell.inverse === inverse) {
            return null;
        }

        this.beforeChange(cellX, cellY, cellX, cellY);
        // A block cell drawn with the other inverse first swaps its colours,
        // so it looks the same (with two terminal colours its inversion is
        // lost: they are the same colour either way round)
        if (cell.type === 'block' && !!cell.inverse !== inverse) {
            [cell.fg, cell.bg] = [cell.bg, cell.fg];
            cell.inverse = inverse;
        }
        if (filled) {
            // clearOtherInk: lit subpixels showing another colour are cleared
            // rather than recoloured (a clean line over a photo)
            const ink = inverse ? this.paperColor() : this.inkColor();
            if (this.clearOtherInk && cell.type === 'block' && !ink.keep &&
                !colorsEqual(inverse ? cell.bg : cell.fg, ink)) {
                cell.subpixels = patternToSubpixels(0, BLOCK_ROWS);
            }
            this.applyCurrentColors(cell, 'block');
        } else {
            // Erased, the cell shows plainly (an inverse blank would be a block)
            if (!paper.keep) cell.bg = { ...paper };
            cell.bold = cell.inverse = false;
        }
        detachWide(this.canvas.cells, cellX, cellY);
        setCellSubpixel(cell, row, col, filled, BLOCK_ROWS);
        return sp;
    }

    handleCharTool(e) {
        if (!this.selectedChar || this.editView() === 'paper') return;   // glyphs are ink

        const c = this.cellCoordsFromEvent(e);
        if (!c) return;
        this.strokeTo(c.cellX, c.cellY, (x, y) => this.placeSelectedChar(x, y));
    }

    placeSelectedChar(cellX, cellY) {
        // A wide char (emoji) needs two cells: skip the last column, where it
        // can't fit, and the tail of the copy just placed while dragging
        const row = this.canvas.cells[cellY];
        if (charWidth(this.selectedChar) === 2 &&
            (cellX === this.canvas.width - 1 ||
             (row[cellX].type === 'wide-tail' && row[cellX - 1].charCode === this.selectedChar))) {
            return;
        }

        this.beforeChange(cellX, cellY, cellX + 1, cellY);
        this.applyCurrentColors(row[cellX], 'char');
        setGridChar(this.canvas.cells, cellX, cellY, this.selectedChar);
        this.updateCell(cellX, cellY);
    }

    // --- Box, line and ellipse tools (drag from dragStart to dragEnd) ---

    // The point a shape drag is at: a cell, or a subpixel for the subpixel style
    shapePoint(e) {
        if (this.subpixelShape()) {
            const sp = this.subpixelCoordsFromEvent(e);
            return sp && { x: sp.sx, y: sp.sy };
        }
        const c = this.cellCoordsFromEvent(e);
        return c && { x: c.cellX, y: c.cellY };
    }

    handleShapeToolDown(e) {
        const p = this.shapePoint(e);
        if (!p) return;
        this.dragStart = p;
        this.handleShapeToolMove(e);
    }

    handleShapeToolMove(e) {
        if (!this.dragStart) return;
        let p = this.shapePoint(e);
        if (!p) return;
        if (e.shiftKey && this.tool !== 'line') p = this.squarePoint(this.dragStart, p);
        this.dragEnd = p;

        if (this.subpixelShape()) {
            // Fill and Recolour change the inside too
            const parts = this.tool === 'line' ? null : this.subpixelShapeParts(this.tool);
            const rects = !parts ? runsOf(this.subpixelLinePoints())
                : this.boxFillMode > 0 ? [...parts.outline, ...parts.inside] : parts.outline;
            this.setOverlay('box-subpixel', rects, true);
        } else if (this.tool === 'ellipse') {
            const r = normRect(this.dragStart, this.dragEnd);   // the paper view: its cells
            this.setOverlay('box', runsOf(ellipsePoints(r.x1, r.y1, r.x2, r.y2).all));
        } else if (this.tool === 'box') {
            const r = normRect(this.dragStart, this.dragEnd);
            if (this.editView() === 'paper') this.setOverlay('box', [r]);   // all of it gets the paper
            else this.showBoxPreview(r);
        } else if (this.editView() === 'paper') {
            this.setOverlay('box', runsOf(this.linePathCells()));
        } else {
            this.showLinePreview();
        }
    }

    // `p` moved so that the shape from `start` to it looks square (a box) or
    // round (an ellipse) on screen (Shift). Subpixels and painted cells
    // count whole; box-drawing lines run through the cells' middles.
    squarePoint(start, p) {
        const subpixel = this.subpixelShape();
        const w = subpixel ? CELL_W / 2 : CELL_W, h = subpixel ? CELL_H / BLOCK_ROWS : CELL_H;
        const whole = subpixel || this.editView() === 'paper' ? 1 : 0;
        const dx = p.x - start.x, dy = p.y - start.y;
        // Spans in units: the longer side sets the shorter one (rounded to
        // the grid), which then sets the longer one, as square as it gets
        let nx = Math.abs(dx) + whole, ny = Math.abs(dy) + whole;
        if (nx * w >= ny * h) {
            ny = Math.round(nx * w / h);
            nx = Math.round(ny * h / w);
        } else {
            nx = Math.round(ny * h / w);
            ny = Math.round(nx * w / h);
        }
        const along = (d, n) => (d < 0 ? -1 : 1) * Math.max(0, n - whole);
        return { x: start.x + along(dx, nx), y: start.y + along(dy, ny) };
    }

    // The cells of the paper view's line from dragStart to dragEnd: two
    // knees (as box-drawing lines go), or straight to the end at any angle
    linePathCells() {
        const { x: x0, y: y0 } = this.dragStart, { x: x1, y: y1 } = this.dragEnd;
        return this.linePath === 'straight' ? linePoints(x0, y0, x1, y1) : computeLinePath(x0, y0, x1, y1);
    }

    cancelDrag() {
        this.dragStart = null;
        this.dragEnd = null;
        this.setOverlay('box', []);
        this.setOverlay('box-subpixel', [], true);
    }

    // --- Subpixel boxes and lines (SUBPIXEL_STYLE), dragStart to dragEnd in
    // subpixel coordinates ---

    // A straight line of subpixels
    subpixelLinePoints() {
        return linePoints(this.dragStart.x, this.dragStart.y, this.dragEnd.x, this.dragEnd.y);
    }

    // A subpixel 'box' or 'ellipse' as rects: its outline (all of it when
    // filled) and the inside (none when filled)
    subpixelShapeParts(shape) {
        const r = normRect(this.dragStart, this.dragEnd);
        if (shape === 'ellipse') {
            const { all, outline, inside } = ellipsePoints(r.x1, r.y1, r.x2, r.y2);
            return this.boxFillMode === 1 ? { outline: runsOf(all), inside: [] } : { outline: runsOf(outline), inside: runsOf(inside) };
        }
        const { x1, y1, x2, y2 } = r;
        if (this.boxFillMode === 1 || x2 - x1 < 2 || y2 - y1 < 2) return { outline: [r], inside: [] };
        return {
            outline: [
                { x1, y1, x2, y2: y1 }, { x1, y1: y2, x2, y2 },
                { x1, y1: y1 + 1, x2: x1, y2: y2 - 1 }, { x1: x2, y1: y1 + 1, x2, y2: y2 - 1 }
            ],
            inside: [{ x1: x1 + 1, y1: y1 + 1, x2: x2 - 1, y2: y2 - 1 }]
        };
    }

    // Set the subpixels in `rects` (clipped to the canvas) in the current
    // colours, repainting each touched cell once
    paintSubpixelRects(rects) {
        const changed = new Map();
        for (const r of rects) {
            const c = this.clipRect(r, true);
            if (!c) continue;
            for (let sy = c.y1; sy <= c.y2; sy++) {
                for (let sx = c.x1; sx <= c.x2; sx++) {
                    const sp = this.paintSubpixel(sx, sy, true);
                    if (sp) changed.set(`${sp.cellX},${sp.cellY}`, sp);
                }
            }
        }
        for (const { cellX, cellY } of changed.values()) this.updateCell(cellX, cellY);
    }

    // Draw the dragged 'box', 'line' or 'ellipse' with subpixels
    commitSubpixelShape(shape) {
        if (shape === 'line') {
            this.paintSubpixelRects(this.subpixelLinePoints().map(p => ({ x1: p.x, y1: p.y, x2: p.x, y2: p.y })));
            return;
        }
        const { outline, inside } = this.subpixelShapeParts(shape);
        // Recolour: the cells inside the outline get the colours too
        if (this.boxFillMode === 2) {
            const cells = new Map();
            for (const r of inside) {
                const c = this.clipRect(subpixelToCellRect(r));
                if (!c) continue;
                for (let y = c.y1; y <= c.y2; y++) for (let x = c.x1; x <= c.x2; x++) cells.set(y * this.canvas.width + x, { x, y });
            }
            for (const { x, y } of cells.values()) {
                const cell = this.canvas.cells[y][x];
                this.beforeChange(x, y, x, y);
                this.applyCurrentColors(cell, cell.type === 'block' ? 'block' : null);
                this.updateCell(x, y);
            }
        }
        this.paintSubpixelRects(outline);
    }

    // An ellipse filling the dragged rect, with subpixels; in the paper view
    // the paper of the cells it covers
    commitEllipse() {
        if (this.editView() === 'paper') {
            const r = normRect(this.dragStart, this.dragEnd);
            this.paintPaper(ellipsePoints(r.x1, r.y1, r.x2, r.y2).all);
            return;
        }
        this.commitSubpixelShape('ellipse');
    }

    // --- Fill tool ---

    handleFillTool(e) {
        if (this.editView() === 'paper') {
            const c = this.cellCoordsFromEvent(e);
            if (c) this.fillPaperAt(c.cellX, c.cellY);
            return;
        }
        const sp = this.subpixelCoordsFromEvent(e);
        if (sp) this.fillAt(sp.sx, sp.sy);
    }

    // The paper view's fill: the cells connected to (x, y) (up, down, left,
    // right) with the same paper get the paper colour; what they hold
    // doesn't matter. Returns the area's size in cells and how many changed.
    fillPaperAt(x0, y0) {
        const W = this.canvas.width, H = this.canvas.height;
        const paper = this.bgColor;
        if (paper.keep || !(x0 >= 0 && x0 < W && y0 >= 0 && y0 < H)) return { count: 0, changed: 0 };
        const target = this.paperCellAt(x0, y0).bg;
        if (colorsEqual(target, paper)) return { count: 0, changed: 0 };
        const seen = new Uint8Array(W * H);
        const stack = [y0 * W + x0];
        const area = [];
        seen[stack[0]] = 1;
        while (stack.length) {
            const i = stack.pop();
            const x = i % W, y = (i - x) / W;
            area.push({ x, y });
            for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
                const j = ny * W + nx;
                if (nx < 0 || nx >= W || ny < 0 || ny >= H || seen[j]) continue;
                seen[j] = 1;
                if (colorsEqual(this.paperCellAt(nx, ny).bg, target)) stack.push(j);
            }
        }
        this.paintPaper(area);
        return { count: area.length, changed: area.length };
    }

    // Fill: the area is the subpixels connected to (sx, sy) that look the
    // same as it: lit or unlit alike, showing the same colour; anything else
    // stops it. A cell holding a character counts as lit all over in its ink
    // colour: it joins a lit area of that colour (a shape made of blocks and
    // slants recolours whole) and stops an unlit one. An unlit area also takes in
    // the unlit subpixels of drawn cells (ones with lit subpixels) showing
    // the paper colour: the paper a shape drawn in these colours put around
    // it. Unlit areas connect up, down, left and right, lit ones also
    // diagonally (drawn lines often only touch at corners, and such a line
    // still bounds an unlit area). What it does there follows the view
    // (the paper view floods cells instead, see fillPaperAt):
    //   ink    lights the area in the ink colour. An unlit area leaves out
    //          cells where that would repaint other lit subpixels (a line
    //          through them).
    //   both   gives every cell the area reaches the paper colour, then the
    //          ink. A cell left out of the ink for a line of another colour,
    //          where the area covers all its unlit subpixels, takes the ink
    //          colour as paper instead: the area looks solid up to the line
    //          (also with the paper colour keep). Started on ink, the same
    //          for the enclosed unlit gaps between the area and such lines.
    // Returns the area's size (0: (sx, sy) is in a character cell, or the
    // colours to use are keep), how many cells changed, and their rect.
    fillAt(sx, sy) {
        // The ink view fills ink, bounded by ink alone (see editView)
        const inkView = this.editView() === 'ink';
        const cols = this.canvas.width, W = cols * 2, H = this.canvas.height * BLOCK_ROWS;
        const ink = !this.fgColor.keep;
        const paper = !inkView && !this.bgColor.keep;
        // Both: cells along lines of other colours take the ink as paper
        // (whatever the paper colour, keep too)
        const solid = !inkView && ink;
        if ((!ink && !paper) || !(sx >= 0 && sx < W && sy >= 0 && sy < H)) return { count: 0, changed: 0 };
        const cellAt = (x, y) => this.canvas.cells[Math.floor(y / BLOCK_ROWS)][x >> 1];
        // A cell's colour slots: lit subpixels show `on`, unlit `off`
        // (inverse swaps them)
        // (the ink view shows them unswapped)
        const slots = (cell) => cell.inverse && !inkView ? { on: 'bg', off: 'fg' } : { on: 'fg', off: 'bg' };
        // A character cell is ink all over (a wide char's tail is its head's)
        const glyphAt = (x, y) => {
            const row = this.canvas.cells[Math.floor(y / BLOCK_ROWS)], cx = x >> 1;
            if (row[cx].type === 'block') return null;
            return row[cx].type === 'wide-tail' && cx > 0 ? row[cx - 1] : row[cx];
        };
        // A block cell's subpixels at the current rows. Cells with others are
        // converted once: for an unlit area, wherever any ink covers (finer
        // lines stay walls, and keep their ink when the area lights the cell)
        const views = new Map();
        const view = (cell) => {
            if (cell.subpixels.length === BLOCK_ROWS) return cell.subpixels;
            if (!views.has(cell)) views.set(cell, resampleSubpixels(cell.subpixels, BLOCK_ROWS, !startLit));
            return views.get(cell);
        };
        const startGlyph = glyphAt(sx, sy);
        const start = startGlyph || cellAt(sx, sy);
        const startLit = !!startGlyph || cellSubpixelAt(start, sy % BLOCK_ROWS, sx % 2, BLOCK_ROWS);
        const colour = start[slots(start)[startLit ? 'on' : 'off']];
        const passPaper = !startLit && !this.bgColor.keep ? this.bgColor : null;
        // Whether (x, y) belongs in the area, worked out as the fill reaches
        // it: a character cell joins an ink area of its colour, and stops an
        // unlit one
        const fits = (x, y) => {
            const glyph = glyphAt(x, y);
            if (glyph) return startLit && colorsEqual(glyph[slots(glyph).on], colour);
            const cell = cellAt(x, y);
            if (view(cell)[y % BLOCK_ROWS][x % 2] !== startLit) return false;
            if (inkView && !startLit) return true;   // paper unseen: any unlit subpixel
            const c = cell[slots(cell)[startLit ? 'on' : 'off']];
            return colorsEqual(c, colour) ||
                (!!passPaper && colorsEqual(c, passPaper) && cell.subpixels.some(row => row[0] || row[1]));
        };
        const steps = startLit
            ? [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]
            : [[-1, 0], [1, 0], [0, -1], [0, 1]];
        const seen = new Uint8Array(W * H);
        const area = [];
        const stack = [sy * W + sx];
        seen[stack[0]] = 1;
        while (stack.length) {
            const i = stack.pop();
            area.push(i);
            const x = i % W, y = (i - x) / W;
            for (const [dx, dy] of steps) {
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
                const j = ny * W + nx;
                if (seen[j]) continue;
                seen[j] = 1;
                if (fits(nx, ny)) stack.push(j);
            }
        }

        // Subpixels (indices) by cell: cell index → [[row, col], ...]
        const byCellOf = (indices) => {
            const map = new Map();
            for (const i of indices) {
                const x = i % W, y = (i - x) / W;
                const k = Math.floor(y / BLOCK_ROWS) * cols + (x >> 1);
                if (!map.has(k)) map.set(k, []);
                map.get(k).push([y % BLOCK_ROWS, x % 2]);
            }
            return map;
        };
        const byCell = byCellOf(area);
        // Both: cells that get the ink as paper (see the end).
        // Started on ink, the unlit gaps between the area and lines of other
        // colours (those cells kept their own ink): unlit subpixels next to
        // it, 4-connected, that reach no cell without ink. (Space between
        // the area and other shapes' ink alone counts as a gap too.)
        const toSolid = new Map();
        if (startLit && solid) {
            const inked = new Map();
            const hasInk = (cell) => {
                if (!inked.has(cell)) inked.set(cell, view(cell).some(row => row[0] || row[1]));
                return inked.get(cell);
            };
            const unlit = (x, y) => !glyphAt(x, y) && !view(cellAt(x, y))[y % BLOCK_ROWS][x % 2];
            const four = steps.slice(0, 4);
            // 1: in a gap so far, 2: in open space
            const done = new Uint8Array(W * H);
            const flood = (j0) => {
                // Only through cells with ink: reaching one without (or open
                // space) ends it, and what it went through is open space
                const part = [j0], stack = [j0];
                done[j0] = 1;
                while (stack.length) {
                    const j = stack.pop(), x = j % W, y = (j - x) / W;
                    for (const [dx, dy] of four) {
                        const nx = x + dx, ny = y + dy, n = ny * W + nx;
                        if (nx < 0 || nx >= W || ny < 0 || ny >= H || done[n] === 1 || !unlit(nx, ny)) continue;
                        if (done[n] === 2 || !hasInk(cellAt(nx, ny))) {
                            for (const p of part) done[p] = 2;
                            return null;
                        }
                        done[n] = 1;
                        part.push(n);
                        stack.push(n);
                    }
                }
                return part;
            };
            const gaps = [];
            for (const i of area) {
                const x = i % W, y = (i - x) / W;
                for (const [dx, dy] of four) {
                    const nx = x + dx, ny = y + dy, j = ny * W + nx;
                    if (nx < 0 || nx >= W || ny < 0 || ny >= H || done[j] || !unlit(nx, ny)) continue;
                    if (!hasInk(cellAt(nx, ny))) continue;
                    gaps.push(...(flood(j) || []));
                }
            }
            for (const [k, subs] of byCellOf(gaps)) toSolid.set(k, subs);
        }
        const box = { x1: cols, y1: this.canvas.height, x2: 0, y2: 0 };
        const changed = new Set();
        const grow = (x1, x2, y) => {
            changed.add(y * cols + x1);
            box.x1 = Math.min(box.x1, x1); box.x2 = Math.max(box.x2, x2);
            box.y1 = Math.min(box.y1, y); box.y2 = Math.max(box.y2, y);
        };
        for (const [k, subs] of byCell) {
            let x = k % cols;
            const y = (k - x) / cols;
            if (this.canvas.cells[y][x].type !== 'block') {
                // A character takes the colours whole (both halves of a wide one)
                if (this.canvas.cells[y][x].type === 'wide-tail' && x > 0) x--;
                const row = this.canvas.cells[y], head = row[x];
                const tail = isWideHead(head) ? row[x + 1] : null;
                const before = JSON.stringify([head, tail]);
                this.beforeChange(x, y, x + 1, y);
                const slot = slots(head);
                for (const cell of tail ? [head, tail] : [head]) {
                    if (paper) cell[slot.off] = { ...this.bgColor };
                    if (ink) cell[slot.on] = { ...this.fgColor };
                }
                if (JSON.stringify([head, tail]) !== before) grow(x, x + (tail ? 1 : 0), y);
                continue;
            }
            const cell = this.canvas.cells[y][x];
            const before = JSON.stringify(cell);
            const slot = slots(cell);
            this.beforeChange(x, y, x, y);
            if (paper) cell[slot.off] = { ...this.bgColor };
            if (ink) {
                // An unlit area: other lit subpixels would take the new ink,
                // so leave the cell (a lit area has all the cell's lit ones'
                // colour, so recolouring them all is right)
                const inArea = new Set(subs.map(([r, c]) => r * 2 + c));
                const others = !startLit && view(cell).flat().some((on, i) => on && !inArea.has(i));
                if (!others || colorsEqual(cell[slot.on], this.fgColor)) {
                    cell[slot.on] = { ...this.fgColor };
                    if (!startLit) {
                        cell.subpixels = view(cell).map(row => row.slice());
                        for (const [r, c] of subs) cell.subpixels[r][c] = true;
                    }
                } else if (solid) {
                    toSolid.set(k, subs);
                }
            }
            if (JSON.stringify(cell) !== before) grow(x, x, y);
        }
        // The cells along lines whose unlit subpixels are all in the area or
        // its gaps take the ink as paper (last, over the paper given above)
        for (const [k, subs] of toSolid) {
            const x = k % cols, y = (k - x) / cols, cell = this.canvas.cells[y][x];
            const set = new Set(subs.map(([r, c]) => r * 2 + c));
            const slot = slots(cell);
            if (!view(cell).flat().every((on, i) => on || set.has(i)) || colorsEqual(cell[slot.off], this.fgColor)) continue;
            this.beforeChange(x, y, x, y);
            cell[slot.off] = { ...this.fgColor };
            grow(x, x, y);
        }
        if (changed.size) this.updateCellRect(box.x1, box.y1, box.x2, box.y2);
        return { count: area.length, changed: changed.size, rect: changed.size ? box : null };
    }

    commitBox() {
        if (this.editView() === 'paper') {
            // The paper of every cell in it
            const { x1, y1, x2, y2 } = normRect(this.dragStart, this.dragEnd);
            const cells = [];
            for (let y = y1; y <= y2; y++) for (let x = x1; x <= x2; x++) cells.push({ x, y });
            this.paintPaper(cells);
            return;
        }
        if (this.boxLineStyle === SUBPIXEL_STYLE) {
            this.commitSubpixelShape('box');
            return;
        }
        const { x1, y1, x2, y2 } = normRect(this.dragStart, this.dragEnd);

        // Fill: when there is a border, fill the interior only; otherwise fill
        // the whole area. The box may reach past the canvas (the collab add-on
        // draws boxes there): only cells on it change.
        const inset = this.boxLineStyle > 0 ? 1 : 0;
        const inside = this.clipRect({ x1: x1 + inset, y1: y1 + inset, x2: x2 - inset, y2: y2 - inset });
        if (this.boxFillMode > 0 && inside) {
            this.beforeChange(inside.x1, inside.y1, inside.x2, inside.y2);
            for (let y = inside.y1; y <= inside.y2; y++) {
                for (let x = inside.x1; x <= inside.x2; x++) {
                    const cell = this.canvas.cells[y][x];
                    if (this.boxFillMode === 1) {
                        detachWide(this.canvas.cells, x, y);
                        clearCell(cell);
                    }
                    this.applyCurrentColors(cell, cell.type === 'block' ? 'block' : 'char');
                }
            }
        }

        const rounded = this.boxLineStyle === ROUNDED_STYLE;
        let chars = computeBoxChars(x1, y1, x2, y2, rounded ? 1 : this.boxLineStyle, this.canvas.cells, boxDrawLookup);
        if (rounded) chars = roundCorners(chars);
        for (const c of chars) {
            this.beforeChange(c.x, c.y, c.x, c.y);
            this.applyCurrentColors(this.canvas.cells[c.y][c.x], 'char');
            setGridChar(this.canvas.cells, c.x, c.y, c.charCode);
        }

        this.updateCellRect(x1, y1, x2, y2);
    }

    showBoxPreview({ x1, y1, x2, y2 }) {
        if (this.boxFillMode > 0) {
            this.setOverlay('box', [{ x1, y1, x2, y2 }]);
            return;
        }
        // Border cells only: top and bottom rows, then the sides between them
        const rects = [{ x1, y1, x2, y2: y1 }];
        if (y2 > y1) rects.push({ x1, y1: y2, x2, y2 });
        if (y2 - y1 > 1) {
            rects.push({ x1, y1: y1 + 1, x2: x1, y2: y2 - 1 });
            if (x2 > x1) rects.push({ x1: x2, y1: y1 + 1, x2, y2: y2 - 1 });
        }
        this.setOverlay('box', rects);
    }

    commitLine() {
        if (this.editView() === 'paper') {
            this.paintPaper(this.linePathCells());
            return;
        }
        if (this.boxLineStyle === SUBPIXEL_STYLE) {
            this.commitSubpixelShape('line');
            return;
        }
        const rounded = this.boxLineStyle === ROUNDED_STYLE;
        let chars = computeLineChars(
            this.dragStart.x, this.dragStart.y,
            this.dragEnd.x, this.dragEnd.y,
            rounded ? 1 : this.boxLineStyle, this.canvas.cells, boxDrawLookup
        );
        if (rounded) chars = roundCorners(chars);   // a line's knees
        for (const c of chars) {
            this.beforeChange(c.x, c.y, c.x, c.y);
            this.applyCurrentColors(this.canvas.cells[c.y][c.x], 'char');
            setGridChar(this.canvas.cells, c.x, c.y, c.charCode);
            this.updateCell(c.x, c.y);
        }
    }

    showLinePreview() {
        const path = computeLinePath(
            this.dragStart.x, this.dragStart.y,
            this.dragEnd.x, this.dragEnd.y
        );
        // Merge the path's straight runs into one rect each
        const rects = [];
        for (const { x, y } of path) {
            const r = rects[rects.length - 1];
            const extendsRow = r && r.y1 === r.y2 && y === r.y1 && (x === r.x2 + 1 || x === r.x1 - 1);
            const extendsCol = r && r.x1 === r.x2 && x === r.x1 && (y === r.y2 + 1 || y === r.y1 - 1);
            if (extendsRow) {
                r.x1 = Math.min(r.x1, x);
                r.x2 = Math.max(r.x2, x);
            } else if (extendsCol) {
                r.y1 = Math.min(r.y1, y);
                r.y2 = Math.max(r.y2, y);
            } else {
                rects.push({ x1: x, y1: y, x2: x, y2: y });
            }
        }
        this.setOverlay('box', rects);
    }

    // --- Text tool methods ---

    handleTextToolClick(e) {
        if (this.editView() === 'paper') return;   // text is ink
        const c = this.cellCoordsFromEvent(e);
        if (!c) return;
        this.history.breakGroup(); // Typing at a new spot is a new undo step
        this.setTextCursor(c.cellX, c.cellY);
    }

    setTextCursor(x, y) {
        if (!this.canvas) return;
        x = Math.max(0, Math.min(x, this.canvas.width - 1));
        y = Math.max(0, Math.min(y, this.canvas.height - 1));
        // The cursor sits on a wide char's head, never its tail
        if (this.canvas.cells[y][x].type === 'wide-tail') x--;

        this.clearTextCursorDisplay();
        this.textCursor = { x, y };
        this.updateTextCursorDisplay();
    }

    clearTextCursor() {
        this.clearTextCursorDisplay();
        this.textCursor = null;
        this.history.breakGroup();
    }

    // The text cursor is a blinking overlay, two cells wide on a wide char
    updateTextCursorDisplay() {
        if (!this.textCursor) {
            this.clearTextCursorDisplay();
            return;
        }
        // Stay on a wide char's head if an edit put a tail under the cursor
        if (this.canvas.cells[this.textCursor.y][this.textCursor.x].type === 'wide-tail') {
            this.textCursor.x--;
        }
        const { x, y } = this.textCursor;
        const x2 = isWideHead(this.canvas.cells[y][x]) ? x + 1 : x;
        if (!this._cursorEl) {
            this._cursorEl = document.createElement('div');
            this._cursorEl.className = 'text-cursor';
            this.overlayLayer.appendChild(this._cursorEl);
        }
        this._cursorEl.style.cssText = `left:${x * CELL_W}px;top:${y * CELL_H}px;` +
            `width:${(x2 - x + 1) * CELL_W}px;height:${CELL_H}px`;
    }

    clearTextCursorDisplay() {
        if (this._cursorEl) {
            this._cursorEl.remove();
            this._cursorEl = null;
        }
    }

    // Previous / next character position in reading order (wrapping across
    // rows, stepping over wide chars' tails), or null at the start / end of
    // the canvas
    prevTextPos(x, y) {
        let p = null;
        if (x > 0) p = { x: x - 1, y };
        else if (y > 0) p = { x: this.canvas.width - 1, y: y - 1 };
        if (p && this.canvas.cells[p.y][p.x].type === 'wide-tail') p.x--;
        return p;
    }

    nextTextPos(x, y) {
        const step = isWideHead(this.canvas.cells[y][x]) ? 2 : 1;
        if (x + step < this.canvas.width) return { x: x + step, y };
        if (y < this.canvas.height - 1) return { x: 0, y: y + 1 };
        return null;
    }

    handleTextInput(key) {
        if (!this.textCursor || !this.canvas) return;

        const { x, y } = this.textCursor;
        const moveTo = (p) => { if (p) this.setTextCursor(p.x, p.y); };

        switch (key) {
            case 'Backspace': {
                const p = this.prevTextPos(x, y);
                if (p) this.setTextCell(p.x, p.y, 32); // Clear with space
                moveTo(p);
                return;
            }
            case 'Delete':
                this.setTextCell(x, y, 32);
                return;
            case 'Enter':
                this.setTextCursor(0, y + 1);
                return;
            case 'ArrowLeft':
                moveTo(this.prevTextPos(x, y));
                return;
            case 'ArrowRight':
                moveTo(this.nextTextPos(x, y));
                return;
            case 'ArrowUp':
                this.setTextCursor(x, y - 1);
                return;
            case 'ArrowDown':
                this.setTextCursor(x, y + 1);
                return;
        }

        // Only accept single printable characters (count code points, not
        // UTF-16 units, so astral chars like emoji aren't rejected)
        if ([...key].length !== 1) return;
        const code = key.codePointAt(0);
        const width = charWidth(code);
        if (width === 0) return; // combining mark: nothing to put in a cell

        // A wide char needs two cells; in the last column, wrap to the next row
        let pos = { x, y };
        if (width === 2 && x === this.canvas.width - 1) {
            pos = this.nextTextPos(x, y);
            if (!pos) return;
        }
        this.setTextCell(pos.x, pos.y, code);
        moveTo(this.nextTextPos(pos.x, pos.y)); // stays put at the last cell
    }

    setTextCell(x, y, charCode) {
        this.beforeChange(x, y, x + 1, y);
        this.applyCurrentColors(this.canvas.cells[y][x]);
        setGridChar(this.canvas.cells, x, y, charCode);
        this.updateCell(x, y);
    }

    updateStatus() {
        const status = document.getElementById('status');
        if (status && this.canvas) {
            status.textContent = `${this.canvas.width} × ${this.canvas.height}`;
        }
    }

    // Drop selections and in-progress drags; they refer to the old canvas extents.
    resetInteractionState(keepImage = false) {
        this.clearSelection();
        this.clearSubpixelSelection();
        this.pasteMode = false;
        this.clearPastePreview();
        if (!keepImage) this.endImagePaste();
        this.cancelDrag();
        this.isDrawing = false;
        this.lastPoint = null;
        this.endStroke();
    }

    resize(width, height) {
        this.resetInteractionState();
        this.recordEdit('Resize', () => {
            this.snapshotCanvas();
            resizeCanvas(this.canvas, width, height);
        });
        this.render();
        this.updateStatus();
    }

    clear() {
        this.recordEdit('Clear', () => {
            this.snapshotCanvas();
            clearCanvas(this.canvas);
        });
        this.drawAll();
    }

    createNew(width, height) {
        this.resetInteractionState();
        this.recordEdit('New', () => {
            this.snapshotCanvas();
            this.canvas = createCanvas(width, height);
        });
        this.render();
        this.updateStatus();
    }

    setCanvas(canvasData) {
        this.resetInteractionState();
        this.recordEdit('Open', () => {
            this.snapshotCanvas();
            this.canvas = canvasData;
        });
        this.render();
        this.updateStatus();
    }
}
