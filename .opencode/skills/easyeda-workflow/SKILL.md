---
name: easyeda-workflow
description: End-to-end EasyEDA Pro workflow guidance for setup, inspection, controlled writes, exports, and reporting through EasyEDA MCP Pro.
---

# EasyEDA Workflow Skill

Use this skill when an AI agent is asked to work with an EasyEDA Pro project through EasyEDA MCP Pro.

This skill is specific to `oaslananka/easyeda-mcp-pro` and must stay aligned with the registered MCP tools in `src/tools/` and the tool list in `README.md`.

## When to use

Use this skill for:

- EasyEDA MCP server setup and health checks
- Bridge extension connectivity checks
- Project inspection
- Schematic and PCB read-only review
- Controlled schematic or PCB write workflows
- BOM, DRC/ERC, board, export, and production review orchestration
- Producing a structured status report for a human engineer

Do not use this skill to bypass EasyEDA Pro, bridge-extension, tool-profile, or scope restrictions.

## Required context

Collect:

- Whether the server is running in `stdio` or `http` transport mode
- Active `TOOL_PROFILE`: `core`, `pro`, `full`, `dev`, or `experimental`
- EasyEDA Pro bridge status
- **Which document tab is focused in EasyEDA Pro** — schematic tools need the schematic tab active, PCB tools need the PCB tab active. A tool called against the wrong tab does not error, it silently returns empty/`not_available` data (e.g. `easyeda_pcb_components` returns `total:0` with no PCB open). If a read tool that should have data returns nothing, check tab focus before assuming the project is empty. To act on another schematic page or PCB without asking the user to switch tabs, see "Targeting another document" below.
- Whether the task is read-only or write-enabled
- Project type: schematic, PCB, BOM, export, sourcing, or production review
- User approval for any write operation
- Output directory requirements for exports

## Targeting another document

Every schematic, PCB, board, DRC/ERC, selection and canvas tool that acts on the focused document accepts an optional `targetDocumentUuid` (a schematic page or PCB UUID of the open project; `easyeda_schematic_sheet_info` with `all_pages` lists pages, and the `scope` form of `easyeda_read_across_documents` reports every page or PCB with its UUID and name). Library editors, system/file tools, project-level tools and most exports do not take it.

- The server reads the current focus, checks that the target belongs to the open project and matches the tool (a PCB tool refuses a schematic page), then opens and activates its tab, waits for it to load (bounded) and re-reads the focus. Only then does the tool run, with `expectedPcbUuid` / `expectedSchematicPageUuid` pinned to the target, so every existing focus guard still applies. Do not also pass a different `expected*Uuid`: a conflicting one is refused. The tool's own selectors must agree with the target: schematic reads run with `scope: focused` (`all_pages` or a different `pageUuid` is refused), `pcbId` must be the target and `tabId` is bound to the target's tab. On a page target, or a page pinned with `expectedSchematicPageUuid`, the tool's inner component and sheet reads are pinned to that page too; an inner read that can only return every page's evidence (`allPages`, `system.inspectComponents`, or the whole-schematic native ERC verdict of `design.erc` / `schematic.validateNetlist`, used by `easyeda_erc_run` and `easyeda_schematic_validate_netlist`) is refused (`TARGET_PAGE_AGGREGATE_READ`); run them without a page target. A targeted export writes a file only when every focus-dependent export call was guarded and returned matching `targetDocument` evidence.
- Any validation or switching failure refuses with `ERR_TARGET_DOCUMENT_SWITCH_FAILED` (`writeOutcome: not_attempted`, `details.reason` such as `open_failed`, `ready_timeout`, `focus_not_confirmed`, `domain_mismatch`, `project_mismatch`, `conflicting_selector`, `not_permitted`, `artifact_guard_unavailable`, `no_restorable_previous_tab`); the tool does not run. The target's domain must also be allowed by the configured tool scopes. A switch that restores focus is refused (`no_restorable_previous_tab`) when the previously focused tab cannot be read.
- Afterwards the previously focused tab is re-activated unless you pass `restoreFocus: false`. The result carries `documentSwitch` (`switched`, `previousDocumentUuid` only when the configured scopes may see that document's domain, `restored`, `restoreError`) and, where the extension verified it, `targetDocument`. A failed restore is reported but does not change the tool's outcome. After a native timeout or unknown outcome in any call (targeted or not), at most one read-only diagnostic request is sent; every later request, mutations and transaction restores included, is refused unsent with `BRIDGE_TIMEOUT_LOCKED` (outcome `unknown`). Restoration is skipped and reported as `restoreSuppressed` (`timedOut: true`). Tabs are never closed, so the target's tab may stay open.
- Targeted calls take an exclusive per-session focus lock; all other document calls share it, so an untargeted call never runs while focus is parked on another tab. If the lock is not free within the bounded wait the call refuses with `ERR_DOCUMENT_FOCUS_BUSY` (`not_attempted`); retry later. If a switch could not restore and confirm the previous focus (failed or suppressed restore), untargeted document calls, including ones already waiting, refuse with `ERR_DOCUMENT_FOCUS_BUSY` and a `FOCUS_RESTORE_FAILED` message (`not_attempted`) until a call with `targetDocumentUuid` or a matching `expectedPcbUuid` / `expectedSchematicPageUuid` confirms focus; such explicit calls still run, but only their requests the guard pins to that document (an unpinned request is refused). An expectation of the other document kind than the tool's, or both expectations at once, is refused (`conflicting_expected_document`). On every path (targeted, expected-only or the focused document) the document's domain must be allowed by the configured tool scopes, e.g. selection and canvas tools under `pcb:read` only refuse a schematic page (`not_permitted`).
- Tools that are not targetable but still act on the focused document (`easyeda_project_save`, the raw API and probe tools, and most others) also share the lock; focus-changing calls (`easyeda_document_activate`, project open/close, `easyeda_execute`, an `easyeda_api_call` of a non-getter `DMT_` or `open*`/`*InEditor` method in either class spelling) take it exclusively.
- `restoreFocus: false` leaves the editor on the target, a persistent focus change that needs the same authorization as `easyeda_document_activate`. It is refused (`reason: persistent_focus_requires_activation`, `not_attempted`) unless the tool's remote risk tier is write or destructive (read- and export-tier tools always refuse it; a read-only annotation alone does not decide this) and the configured tool scopes also allow `easyeda_document_activate` (`project:read`), so a client limited to, say, `checks:read` is refused. Call `easyeda_document_activate` explicitly instead.
- Remote Relay limitation: every relayed call is bound to one paired session (reads included), and the relay enforces that session's advertised document on each request. Until the relay supports an authorized document transition, `targetDocumentUuid` (and `easyeda_read_across_documents`) over the relay is refused before any switch (`reason: relay_document_bound`, `not_attempted`) unless it names the already-focused, advertised document. Switch documents in EasyEDA (or reselect in Cloud) and call without a target.
- `easyeda_read_across_documents` (full profile) runs one low-risk read-only document tool on listed `documents` (max 20) or on `scope: all_schematic_pages | all_pcbs`, sequentially, restoring the original focus once at the end. It returns one `{ documentUuid, name, documentType, ok, result | error }` entry per document; one document's failure does not stop the others, but a switching, lock or timeout failure stops further switching (the rest are `skipped`). The same restore rules apply to its single restore. It only lists and reads document kinds the configured tool scopes may read, and names the originally focused document only when its kind is visible. It refuses write tools and itself, and refuses up front when the originally focused tab cannot be read.

## Engineering review handoff

For requests spanning electronics requirements, schematic/ERC, layout,
routing/DRC, DFM/DFT and final validation, load the canonical
`skills/design-validation/references/engineering-review.md` **on demand**.
Keep `design-validation` as the validation skill and this skill as the
transport, focused-document and controlled-write workflow. The reference
routes to registered lookup topics and tools, not another agent or rule store.

A declared datasheet limit or factory process profile is not a verified
manufacturer source; a generic routing recommendation is not native DRC.
Report ERROR/WARNING/UNKNOWN separately. No skill instruction substitutes for
actual MCP `confirmWrite`, user write approval, remote scope/approval, native
readback or human fabrication/sign-off controls.

## Primary MCP tools

### Diagnostics and capability discovery

- `easyeda_health_check`
- `easyeda_bridge_status`
- `easyeda_get_capabilities`
- `easyeda_get_server_config`
- `easyeda_get_tool_profiles`
- `easyeda_get_feature_flags`
- `easyeda_observability_report`
- `easyeda_run_self_test`
- `easyeda_api_inventory`

### Schematic read workflow

- `easyeda_schematic_nets`
- `easyeda_schematic_components`
- `easyeda_schematic_net_detail`
- `easyeda_schematic_sheet_info`
- `easyeda_schematic_component_pins`
- `easyeda_schematic_check_collisions` — sheet-wide pin-coordinate collision scan; see "Known write-safety caveats" below
- `easyeda_schematic_validate_netlist`
- `easyeda_schematic_verify_write`

### Controlled schematic write workflow

Use only after explicit permission and bridge capability confirmation.

- `easyeda_schematic_place_component`
- `easyeda_schematic_add_wire`
- `easyeda_schematic_add_text` — free-standing text label (section headers, notes); cosmetic only, not a net label
- `easyeda_schematic_add_rectangle` — grouping/divider box for organizing a busy schematic into labeled blocks; pair with add_text for the title
- `easyeda_schematic_add_circle` — decorative circle marker; cosmetic only
- `easyeda_schematic_add_polygon` — closed custom shape from 3+ vertices (callouts, block-diagram elements); cosmetic only
- `easyeda_schematic_set_title_block` — edit title block text fields (Company, Version, Drawn, Reviewed, Page Size) only. **Do not attempt to widen this tool to other title-block fields** (Symbol, Border, Device, Name, Description, Width/Height, Region\*, "@"-prefixed, ID): a past attempt to round-trip the full snapshot corrupted a real project's title block (EasyEDA Pro's own Log panel flagged "abnormal data" on the Symbol/Device property) — those fields are read-only through this native API, either silently ignored or throwing a native TypeError, and are only fixable via the EasyEDA Pro UI
- `easyeda_schematic_set_pin_no_connect` — set or clear EasyEDA's native intentional no-connect state on one exact component pin; this does not create a net or flag primitive
- `easyeda_schematic_create_net_flag`
- `easyeda_schematic_create_net_port`
- `easyeda_schematic_connect_pin_to_net`
- `easyeda_schematic_connect_pins_by_net`
- `easyeda_schematic_modify_primitive`
- `easyeda_schematic_delete_primitive`
- `easyeda_schematic_add_bus` — named bus polyline on the focused schematic page (horizontal/vertical segments, coordinates pass through unconverted); preview first, then apply with `confirmWrite: true`
- `easyeda_schematic_sync_to_pcb`
- `easyeda_project_save`

**Native No Connect is pin state, not a net primitive.** Use `easyeda_schematic_set_pin_no_connect` only for pins intentionally left open. Resolve the exact pin first with `easyeda_schematic_component_pins`; set `noConnected: true`, verify `no_connected: true`, and use `false` to clear it. Never emulate this with a drawn X, `create_net_flag`, or `createShortCircuitFlag`, and never apply it to a pin that already belongs to a net.

**Connectivity model:** wires/stubs sharing the same `netName` merge into one net regardless of physical location or distance — prefer `connect_pin_to_net`/named stubs over drawing a continuous route when the goal is just correct connectivity, not a hand-routed look. The collision guard (`NET_COLLISION`) only catches a foreign net at an _exact_ touched coordinate (a wire/pin/flag endpoint) — it does not catch a wire whose interior merely crosses a foreign point. EasyEDA also rejects diagonal (non-axis-aligned) wire segments outright; keep routing to horizontal/vertical only.

**`easyeda_schematic_sync_to_pcb` is not fire-and-forget.** It is the dependable way to get a schematic-placed part (`addIntoPcb: true`) onto the linked PCB — `easyeda_pcb_place_component`'s direct native create may hang (see PCB write workflow note below) — but calling it only _opens a confirmation dialog in EasyEDA Pro's UI_; the tool call itself returns success immediately regardless of what happens next. A human must click through that dialog before the part actually appears on the board. Always verify with `easyeda_pcb_components` after asking the user to approve the dialog — never report a PCB sync as complete based on the tool's return value alone.

**Known write-safety caveats (read before any batch/multi-component build):**

- **A timeout is not proof of failure — never retry blind.** Bridge calls have a default 15s timeout. If a write call times out or errors, the EasyEDA-side operation may have completed anyway (the response just arrived too late to be matched to the request). `easyeda_schematic_place_component` now auto-reconciles this itself on a timeout-like error — it re-checks the sheet for a matching component before reporting failure, and returns `reconciled: true` (safe, do not retry) or `unconfirmed: true` (genuinely unknown) instead of a flat `success: false`. For every other write tool, the rule still applies manually: re-query real state — `easyeda_schematic_components` / `easyeda_schematic_nets` — and check whether the intended change is already there _before_ deciding whether to retry. Retrying without checking first is how duplicate components get created.
- **Connected component moves fail closed; the bridge does not follow wires (#945).** When `easyeda_schematic_modify_primitive` changes a component's position, the extension first reads its native pins and wire segments, including interior contacts. A detected connection raises `CONNECTED_COMPONENT_MOVE_UNSAFE`; missing or unverifiable pin/wire geometry raises `MOVE_CONNECTIVITY_UNVERIFIED`. Both refuse the move **before mutation**. `followedWireIds: []` and `wireFollowFailures: []` are legacy result fields, **not evidence that any wire followed or that connectivity survived**. **Effective component rotation and mirroring through the MCP modify bridge are also refused with `MOVE_CONNECTIVITY_UNVERIFIED` until source-matched pin remapping can be verified; unchanged orientation values and unrelated metadata edits remain allowed.** Set orientation during initial component placement, or use the native editor with manual review rather than expecting bridge wire-follow. Place components at their final positions _before_ wiring; for an already wired component, plan and review any manual rewire instead of assuming automatic following. Even after a permitted unwired move, independently inspect `easyeda_schematic_nets`, netlist/ERC and the canvas. Historical live tests found `SCH_PrimitiveWire.getAll()` could miss same-session wires, so the preflight is conservative but **not proof of complete connectivity**. See `docs/architecture/production-schematic-engine.md` and [[easyeda_hotswap_getall_staleness]].
- **Net flag/port relocation is not verified (#945).** Modifying a net flag or net port's position, rotation, or mirror is rejected before native setters when it would change placement. An unchanged placement is a no-op; intentional net-name edits remain supported. Place/reconnect these markers in the native editor only after reviewing the affected nets.
- **Coordinate collisions cause silent shorts, and the native collision guard has blind spots.** EasyEDA merges any two primitives that share an exact `(x,y)` — regardless of net name — the moment either one is wired. The `NET_COLLISION` guard on `connect_pin_to_net`/`add_wire` only sees pins that are _already_ part of a net (via a touching wire); a pin that has never been wired yet is invisible to it. It also (live-verified, see [[easyeda_hotswap_getall_staleness]]) can miss wires created earlier in the _same_ session, at least under the dev hot-swap workflow — root cause not yet confirmed as hot-swap-specific vs. general. `easyeda_workflow_place_block`/`power_rail`/`decouple_ic`/`connector_breakout` reconcile pin-vs-pin collisions automatically at apply time (nudging offenders, failing with `WORKFLOW_PIN_COLLISION` if unresolved), but inherit the same `getAll()`-based blind spot for wires. For any placement done _outside_ those workflow tools, call `easyeda_schematic_check_collisions` afterward — but treat a clean result as a strong signal, not absolute proof, and do a final visual/`schematic_nets` check on anything safety-critical.
- **Cache device pin dumps within a session.** A given `deviceUuid`'s pin layout is constant — look it up once per device type and reuse it, rather than re-requesting the full component/pin dump every time you reference that device again (it's a large, unchanging payload).
- **Don't request `canvas_capture`'s inline base64 unless you actually need to re-examine the image data.** The captured image is already rendered for the user; repeatedly capturing burns a large payload for no benefit — capture once, review it, then continue.
- **Net-naming ambiguity (e.g. `VIN` vs `VBUS`) must be resolved explicitly, not silently.** If a design brief calls for two net names that turn out to be the same physical rail in the actual topology, say so out loud in the report (state the simplification) rather than quietly picking one name and dropping the other.
- **Don't hand-size section boxes before every component in them is placed.** A rectangle drawn early is routinely too small once the real component cluster lands (the classic "BOOT0 box looks empty", "SPI FLASH box overlaps the decoupling caps" showcase-cosmetic failure). Use `easyeda_workflow_layout_section` after placing a section's components: it computes the box from their real pin extents and creates (or, given `replaceRectanglePrimitiveId`/`replaceTitlePrimitiveId`, replaces) the rectangle and title. It reports overlap with other rectangles and page-size overflow as warnings — it never tries to resize the page itself.

### PCB and board workflow

- `easyeda_board_layers`
- `easyeda_board_stackup`
- `easyeda_board_dimensions`
- `easyeda_board_features`
- `easyeda_pcb_constraint_check`
- `easyeda_pcb_constraint_report`
- `easyeda_pcb_production_review`

### Controlled PCB write workflow

Use only after explicit permission and bridge capability confirmation.

- `easyeda_pcb_place_component_group`
- `easyeda_pcb_route_path_plan`
- `easyeda_pcb_place_component` (v3) — places a library device or footprint selected by `{libraryUuid, uuid, kind}` at native-mil `x`/`y` on layer 1 or 2. Preview first; apply needs `confirmWrite: true`, lists PCB components before and after, and succeeds only when exactly one new part appears at the requested position and layer. The native `PCB_PrimitiveComponent.create()` has hung on earlier runtimes: a timeout returns `writeOutcome: unknown` or `applied_unacknowledged` after one read-back. Check `easyeda_pcb_components` and **never retry blindly**. Fallback path: place the part with `easyeda_schematic_place_component` (`addIntoPcb: true`, the default), then `easyeda_schematic_sync_to_pcb` (see the human-in-the-loop caveat above). Once the part exists on the PCB, `easyeda_pcb_modify_component` repositions/rotates it.
- `easyeda_pcb_add_arc` — two-point arc line on a PCB layer; coordinates and width in native mil
- `easyeda_pcb_add_dimension` — length, radius or protractor dimension on a silkscreen, document, mechanical or custom layer; coordinates in native mil
- `easyeda_pcb_add_track`
- `easyeda_pcb_add_via`
- `easyeda_pcb_add_zone` — **intentionally unavailable / fail-closed**. The native nine-argument `PCB_PrimitivePour.create()` signature is known and can create a pour border, but EasyEDA Pro 3.2.149 can partially persist or coerce requested state and does not provide a trustworthy create → rebuild → associated `PCB_PrimitivePoured` read-back path for a newly API-created pour. Do not attempt zone creation through this tool. To create a real filled pour use `easyeda_pcb_add_pour` (below); use `easyeda_pcb_rebuild_copper` for already-existing positive copper pours.
- `easyeda_pcb_rebuild_copper` — rebuild **existing** positive copper pours after routing/via changes. Requires `confirmWrite: true`, verifies derived copper through `PCB_PrimitivePoured`, and is not transaction-covered. If the call times out, inspect the PCB before retrying because the write outcome is unknown. This does not create pours and does not support inner `PlaneZone` objects. `strategy: auto` (default) uses the class-level rebuild (fills attributed per pour id) when only `pourIds` are given and the extension supports it, otherwise the per-instance path; `ids` / `layer` / `instance` force one path.
- `easyeda_pcb_add_text` — silkscreen/label text on a PCB layer (typically Top/Bottom Silkscreen, layer id 3/4); fontFamily must be a name the runtime's font list contains — the default `NotoSansMonoCJKsc-Regular` is live-verified to work
- `easyeda_pcb_add_silkscreen_line` — non-electrical decorative line (section dividers, board art); reuses the same primitive as add_track but with an empty net name so it never appears in the netlist/ratsnest
- `easyeda_pcb_modify_component`
- `easyeda_pcb_delete_component`
- `easyeda_project_save`

### PCB setup, rules and routing (full profile)

Always preview first (`mode: preview` performs no write), then apply with `confirmWrite: true` and inspect the read-back the tool reports.

- `easyeda_pcb_set_copper_layer_count` — even count from 2 to 32; **lowering the count can discard inner copper**
- `easyeda_pcb_add_custom_layer`
- `easyeda_pcb_manage_net_class` — create, delete, rename, add or remove nets; net names are checked against the board first
- `easyeda_pcb_manage_differential_pair`
- `easyeda_pcb_manage_equal_length_group`
- `easyeda_pcb_fanout` — the native call only acknowledges a job; read-back compares track/via counts, so check the board afterwards
- `easyeda_pcb_clear_routing` — removes **all** routed tracks and vias; apply also requires `acknowledgeRoutingLoss: true`

### Library authoring (full profile)

These tools are implemented against the `@jlceda/pro-api-types` 0.4.33 contract and have not been verified against a live EasyEDA runtime. Preview first, then apply with `confirmWrite: true`; treat their read-back as the evidence, not the call's return value.

- `easyeda_library_list_libraries` — find the `libraryUuid` (personal, project, system and named libraries)
- `easyeda_library_get_item` — read one footprint, symbol, device or 3D model by `kind`, `uuid` and `libraryUuid`
- `easyeda_library_create_footprint` / `easyeda_library_create_symbol` / `easyeda_library_create_device` — create empty footprints/symbols, or a device that references existing items (each reference is read first)
- `easyeda_library_link_3d_model` — link an existing 3D model to a footprint or device (no offset/rotation API exists); confirm device links in the EasyEDA editor, because the device thumbnail or associations may not survive the native modify
- `easyeda_library_open_in_editor` — open a footprint or symbol in the editor; required before any editor tool below
- `easyeda_project_create_document` — create a schematic, schematic page, PCB or board in the open project

**Footprint and symbol editor authoring.** Open the item with `easyeda_library_open_in_editor`, confirm the focused tab with `easyeda_library_editor_state`, then use `easyeda_library_footprint_wizard` / `easyeda_library_symbol_wizard` (destructive: they regenerate the open item) or `easyeda_library_footprint_add_primitives` / `easyeda_library_symbol_add_primitives`. Finish with `easyeda_library_editor_save`; its `saved_ack` is not proof of persistence, so re-open or read the item back before reporting it saved. The editor tools never open or switch tabs themselves; a focus change during a batch makes the outcome unknown.

**3D models.** `easyeda_library_upload_3d_model` uploads a STEP, STL or OBJ file from inside `ARTIFACT_DIR` (or base64 content) into a 3D model library. Preview first: models over about 1 MiB need a larger `BRIDGE_MAX_PAYLOAD_SIZE` (the tool refuses with `MODEL_TOO_LARGE` and the exact limit). Then link the uploaded model with `easyeda_library_link_3d_model`. A timeout means the upload outcome is unknown: search the library before any retry.

### Pours, editing, imports and project management (full profile)

Contract-verified against `@jlceda/pro-api-types` 0.4.33 with mocked tests only; not live-verified. The PCB/schematic writes in this section pin the focused document (or `expectedPcbUuid` / `expectedSchematicPageUuid`): a tab switch before the first native write refuses it (`not_attempted`). `easyeda_pcb_rebuild_copper` keeps that one pin through its fallback from pour rebuild to the legacy copper rebuild. One-call writes such as `easyeda_pcb_add_track`, `easyeda_pcb_add_via` and `easyeda_pcb_modify_component` pin the focused PCB when you omit `expectedPcbUuid` (an unreadable focus refuses with `not_attempted`) and guard every native call with that pin; still pass `expectedPcbUuid` when several PCBs are open. Compound writes (pour create/rebuild, image add, multi-segment tracks) re-check focus before each later native step, including rollback and its read-back. These are point-in-time checks, not a lock: a switch away and back between two checks is not detected, so do not switch tabs while a write runs. A multi-segment track without `expectedPcbUuid` pins the PCB focused when it starts and refuses before its first segment if that identity or the line inventory cannot be read; its rollback deletes only segment ids that were absent from that baseline and is `confirmed` only when the line inventory reads back equal to the baseline (a segment create that returned no id or a pre-existing id leaves it unconfirmed). On a focus change or any native timeout, including a timed-out verification read or compensating delete, they stop: no commit, rollback, delete or retry, at most one diagnostic read, and an open command group is left dangling for you to inspect and then commit or roll back. Because earlier steps may already have written, that outcome is `unknown` or `partial`. After an unverified copper write (pour create or rebuild) the extension refuses further copper writes (`RECONCILIATION_REQUIRED`) until you inspect the PCB and reload the extension. A rebuilt pour counts only when the native rebuild returned that pour's filled copper records and each reads back identically (same Poured id, owning pour, layer and fill geometry) with no other copper left on the pour. An omitted pour, an empty returned record or a post-state mismatch stays unverified and keeps the `RECONCILIATION_REQUIRED` latch, like any other ambiguous outcome. A return identical to the old copper that equals a fully read post-state is `unchanged` (not verified as rebuilt) and does not latch. `rebuildCopperRegions` (strategy `ids`) omits inner-layer pours, so strategy `ids` refuses inner-layer targets before writing (`POUR_LAYER_STRATEGY_REQUIRED`); rebuild them with strategy `layer`. With `allowUnfilled`, `created_unfilled` needs a readable read-back showing no copper on the new pour; unreadable copper, or copper the rebuild return does not prove, is `unknown`. Preview first, apply with `confirmWrite: true`, and trust the read-back, not the native return value. A timeout means the outcome is unknown: read back before any retry.

- **Pours and images:** create a filled copper pour with `easyeda_pcb_add_pour` (create, rebuild and verify in one call; no copper → rolled back unless `allowUnfilled`); rebuild existing pours with `easyeda_pcb_rebuild_copper`; place a PNG/JPEG logo with `easyeda_pcb_add_image` (traced to a polygon; small inline images only).
- **Import, export and compare:** import a project file with `easyeda_project_import` (preview validates and can dry-run) and library files with `easyeda_library_import` (optional Altium/DISA conversion); export source files (project, document, device, symbol, footprint and more) with `easyeda_export_source_file`; extra manufacturing/data formats with `easyeda_export_design_file`; compare two netlists, schematics or PCBs with `easyeda_compare_designs` (capped list, `truncated` flag).
- **PCB editing:** change one primitive's typed properties with `easyeda_pcb_modify_primitive`; delete up to 200 primitives of one kind with `easyeda_pcb_delete_primitives` (destructive; `expectedCount`); add pads with `easyeda_pcb_add_pad` and copper fills with `easyeda_pcb_add_fill`; group several writes into one undo step with `easyeda_pcb_command_group` (high risk: rollback and undo discard the grouped edits; begin → writes → commit/rollback; a dangling group must be inspected, then committed or rolled back; begin is refused while another PCB write is still running, and PCB writes are refused while a dangling group, another write's internal group or a close is in flight; an ungrouped PCB write with an unknown outcome leaves a dangling marker (status shows owner `ungrouped-write`) that blocks begins and PCB writes until you inspect the PCB and `forget` it; this admission covers every PCB write tool, including the one-call writes, layer, stackup, outline and DXF-outline writes, design-rule edits, auto-job start/cancel, autoroute, floorplan apply, schematic import and PCB writes through `easyeda_api_call` (which refuses raw command-group paths), and is held through each write's read-back; `easyeda_extension_call` is not covered, and a started auto job keeps writing after its call returns); manage pad-pair groups with `easyeda_pcb_manage_pad_pair_group` (verification depends on the runtime: with `PCB_Drc.getAllPadPairGroups` the groups are read back and compared; without it the write is `applied` with `verified: false`); replace the board netlist with `easyeda_pcb_import_netlist` (destructive; the current netlist is backed up to `ARTIFACT_DIR` first).
- **PCB panelization (alpha native API):** `easyeda_pcb_panelize` previews or applies `create` (rows/columns 1-50, V-cut or stamp-hole joins, rails, tooling holes, fiducials; lengths in mil) and `modify` (changes only the panel render primitive, by `renderPrimitiveId`). Apply needs `confirmWrite` and runs in a command group. A create is never `verified`: its generated ids are checked fresh against a complete, validated baseline and read back, but no native inventory lists panel render primitives, so the render id's freshness stays unproven. A modify is `verified` only when a read-back of the same render id exposes every requested field equal (the d.ts does not guarantee those getters), and `not_applied` only when they are observable and unchanged. `onlyOutline: false` copies the board contents into every cell. A failed create is rolled back (or only provably fresh real primitives are deleted; the render primitive cannot be deleted natively). A timed-out preflight read refuses; any timeout after dispatch stops all further native calls and returns `unknown` with a dangling group.
- **Selection, view, DRC and rules:** read the selection with `easyeda_get_selection`, change it or cross-probe with `easyeda_select`, and change PCB view state (layer visibility, active layer, net highlight, 3D preview and its camera) with `easyeda_pcb_view`; page DRC violations with `easyeda_drc_details` (`source: last` reads the previous run; an incomplete check is never a pass); edit design rules with `easyeda_pcb_edit_design_rules` (preview → apply with `expectedBaselineSha256`; backup first, one restore attempt on mismatch).
- **Documents and library items:** rename, copy, delete or reorder project documents with `easyeda_project_manage_document` (delete needs `confirmName` and refuses when the focused document is the target or anything its delete may also remove; a rejected delete is `not_applied` only when the target and every possibly linked document read back unchanged; apply needs a readable current project, and any timed-out read stops the run: refused before the write, `unknown` after it); find library items with `easyeda_library_search`; delete, copy or rename them with `easyeda_library_manage_item`; edit footprint/symbol source with `easyeda_library_get_source`, then `easyeda_library_update_source` with `expectedBaseSha256` (automatic backup). Footprint source works; symbol source read/update (`kind: symbol`) times out on API 0.4.33 because `LIB_Symbol.getDocumentSource` never settles, so edit symbols in the editor instead.
- **Auto jobs, arrangement, connectors, layers and stackup:** start, poll, cancel or read the log of the native autorouter/autolayout with `easyeda_pcb_auto_job` (terminal status reports the board diff); auto-arrange a schematic page with `easyeda_schematic_auto_arrange` (not reversible through the API; backs up the page first by default); add off-page connectors, short-circuit flags or generic ports with `easyeda_schematic_add_connector`; lock, modify, remove custom layers or set net colours with `easyeda_pcb_manage_layer`; overwrite, save, rename, delete or set the default physical stackup with `easyeda_pcb_stackup_edit` (backup and deep-compare read-back).
- **Reusable circuit blocks (CBB):** find a module with `easyeda_library_search` (`kind: cbb`), then place it with `easyeda_schematic_place_cbb` (needs `schematic:write`) or `easyeda_pcb_place_cbb` (needs `pcb:write`; `project:write` alone is not enough). On the schematic tool use `target: schematic_page` (recommended; native `placeCbbSchematicPage`, EasyEDA v4.2+), `schematic_symbol` for the module symbol, or `schematic_circuit`. Both tools pin the focused page or PCB before resolving the CBB with `LIB_Cbb.get` and keep that pin for every later call, so focus moving mid-placement refuses instead of retargeting. Preview shows the inner page/symbol/PCB UUID it will use; pass `innerUuid` when the CBB lists several. Page and PCB placement return only a boolean, so a success is `applied` with `verified: false` and `candidateIds` from before/after inventories of every class the module can add (schematic objects and net-label attributes; PCB parts, tracks, arcs, vias, pads, copper, text and graphics); those ids are never deleted. `false` is `not_applied` only when every inventory is complete (no missing getter, blank or duplicate id) and reads back unchanged; otherwise `unknown` with the candidates. PCB placement runs inside the shared PCB command-group admission: it joins an open external group or begins and commits its own, refuses while another writer or a dangling group holds the PCB, and a timeout leaves the group dangling with no further call. `schematic_symbol` requires the returned id to be fresh and its read-back to be exactly that primitive with matching `Cbb`/`CbbSymbol` library, module and symbol UUIDs; it deletes only that id on a coordinate mismatch, never when identity is contradictory or unreadable, and a getter timeout is `unknown`. `schematic_circuit` is kept for when EasyEDA implements it: on API 0.4.33 `addCbbCircuitFromFile` is a stub, so it returns `NOT_IMPLEMENTED` → `not_applied`. It places through the source API inside the extension (a non-empty `.epro`/`.epro2` File that never leaves EasyEDA), re-resolving the project, schematic and page names right before the write; `nameConflict` defaults to `reject`. A result with any malformed id or missing field is rejected, `landingLibraryUuid` must be the pinned project, and the returned ids are verified fresh on the pinned page, but the group id has no independent read-back, so a placed circuit stays `verified: false`. Any timeout, including a native `PERSIST_TIMEOUT`, stops compensation and further reads after at most one diagnostic read. Native `reimportWhenNameRepeated` defaults to true and can re-import over the project's existing module copy, so page and PCB placement always send `false` (the symbol API has no such option).

### Diagnostics and regression (dev profile)

- `easyeda_live_write_regression` — exercises real schematic and/or PCB write paths (place/connect/wire/delete, via/track/list/delete) against the connected bridge in one call and reports pass/fail per step, self-cleaning afterward. Useful to sanity-check the bridge/extension itself before trusting a larger write workflow, or to reproduce a suspected regression. Requires `testDeviceItem` (resolve one via `easyeda_schematic_search_device` first) and the matching tab focused per scope.

### Export and visual workflow

- `easyeda_canvas_capture`
- `easyeda_canvas_capture_region`
- `easyeda_canvas_locate`
- `easyeda_export_gerbers`
- `easyeda_export_pick_place`
- `easyeda_export_pdf`
- `easyeda_export_netlist`
- `easyeda_production_qa_artifacts`
- `easyeda_jlcpcb_quote_workflow`

## Workflow

1. Start with `easyeda_health_check`, `easyeda_bridge_status`, and `easyeda_get_capabilities`.
2. Confirm the active tool profile and scope boundary with `easyeda_get_tool_profiles` and `easyeda_get_feature_flags`.
3. Determine whether the task is read-only, controlled write, export, sourcing, or validation.
4. For read-only review, inspect schematic, board, BOM, DRC/ERC, and export readiness with the relevant L1 tools.
5. For write workflows, state the exact intended mutations before tool use and require explicit approval.
6. Apply the smallest safe write set. Prefer semantic tools over `easyeda_api_call`.
7. Save only when appropriate with `easyeda_project_save`.
8. Validate after mutation with schematic netlist, DRC/ERC, board constraint, and production checks. Do this after _every_ batch write, not just at the end — see "Known write-safety caveats" above for why a write's own return value cannot be trusted alone.
9. Report verified tool output separately from assumptions and user-supplied requirements.

## Quality checks

A complete EasyEDA workflow response must include:

- Server and bridge health
- Active profile and scope assumptions
- Tools used
- Project observations
- Changes made or proposed
- Validation evidence
- Unsupported or unavailable capabilities
- Required human-review items

## Failure modes

Stop and report clearly when:

- EasyEDA Pro is not connected through the bridge
- The active tool profile does not expose the required tool
- Required write permission is missing
- A bridge API returns unsupported-method or unavailable-runtime errors
- A read tool returns an empty/`not_available` result where data was expected — check document tab focus before concluding the project is empty (or rerun it with `targetDocumentUuid`)
- A targeted call refuses with `ERR_TARGET_DOCUMENT_SWITCH_FAILED` or `ERR_DOCUMENT_FOCUS_BUSY` — nothing ran; report the reason instead of retrying blindly
- A project cannot be saved or exported
- `easyeda_pcb_add_zone` is requested directly — report that zone creation is unsupported instead of attempting the fail-closed call
- `easyeda_pcb_place_component` returns `unknown` or `applied_unacknowledged` — read back `easyeda_pcb_components` and use the schematic place + sync fallback rather than retrying
- The user requests raw execution or unsafe full-control behavior without explicit enabled gates

## Output format

Return:

- Context
- Health/capability state
- Workflow performed
- Tool evidence
- Changes or proposed changes
- Validation result
- Blockers and next actions

## Safety rule

Do not claim an EasyEDA project is manufacturing-ready based only on write success. Manufacturing readiness requires validation, export review, and qualified human approval.
