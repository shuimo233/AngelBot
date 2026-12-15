# AngelBot UI

Import controls from `src/ui` (or the corresponding relative path). This entry also loads the shared control stylesheet. The sole theme owner is `src/ui/tokens.css`; `system.css` owns typography, focus and shared surfaces. Load both once at the application entry. Page styles own layout, not control colors.

```tsx
import { Button, TextField, Switch } from '../../ui';

<TextField label="名称" hint="用于识别这个任务" value={name} onChange={(event) => setName(event.target.value)} />
<Switch label="完成时通知" checked={notify} onChange={(event) => setNotify(event.target.checked)} />
<Button variant="primary" busy={saving} onClick={save}>保存</Button>
```

- `Button` preserves native attributes and refs. Its default `type` is `button`, default variant is `secondary`, and `busy` prevents repeat activation without replacing the label. Variants: `primary`, `secondary`, `ghost`, `danger`; sizes: `normal`, `small`.
- `IconButton` requires `label`, uses it as the accessible name and default tooltip, and treats its icon as decorative.
- `Input` and `Select` preserve native attributes, event handlers and refs. Use them when a page already provides a label; add `invalid` for a validation state.
- `TextField` adds a connected label, hint and error. `multiline` selects a native textarea; `rows` defaults to `3`. `SelectField` accepts native children or an `options` array. Both retain caller-provided `id` and `aria-describedby`.
- `Switch` is a native checkbox: use `checked`/`defaultChecked`, native `onChange`, and a required label. It supports keyboard Space, form submission and disabled state without a custom event model.
- `Dialog` is controlled with `open`, `title`, `onClose`, and children. It portals to `document.body`, traps focus, handles Escape/backdrop clicks and restores the trigger. `initialFocusSelector` is scoped to the dialog and should identify an enabled control. Use `role="alertdialog"` for a blocking confirmation; `ConfirmDialog` already chooses safe cancel as its initial focus.

Keep the existing one-modal-at-a-time convention. This layer deliberately does not introduce modal stacking or a new dependency. Settings' old field imports remain value-callback adapters to this one implementation. Legacy `.btn` and button variant/size classes are compatibility selectors in `primitives.css`; use the exported controls for new work.

## Visual language

Use neutral reading surfaces and low-saturation blue-grey for actions, focus, selection and links. Reserve gold for brand details. Keep character artwork in navigation, welcome and library surfaces. Identify speakers in ordinary conversation through text and alignment. Use local fonts and the 4/8px spacing grid.

Light falls from above. Primary buttons have the clearest lower edge; secondary controls have less relief. Inputs can read slightly recessed. Dialogs have higher elevation. Use shared motion and elevation tokens in primitives. Keep navigation labels and streaming text stationary. Hover, press and focus must stay legible with reduced motion.

Settings, Library and Automation opt into the r12 prototype's tactile controls with `<TactileControls.Provider value>`. The same `Button`, `RadioChoices` and `Switch` components then draw independent key faces, inset tracks and square thumbs. The setting follows React portals. Ghost controls, icons, navigation and regular chat retain their lighter treatment. Keep the native target fixed and move only the face. Tune the shared `--ui-key-*` tokens in `tokens.css` and the control states in `tactile.css`. Use the gallery’s form examples for preview, then check pointer, keyboard and reduced motion on the actual page, including dialogs rendered through portals.

Use proximity, heading hierarchy and small surface differences to group content. `.ui-surface` and notices have no decorative outline; ordinary buttons use a quiet fill instead of an outlined box. Do not give every section, navigation item or list row a divider. Keep visible input boundaries, error cues, selected-state markers and keyboard focus; tables/tree connectors and genuinely separate embedded content can retain necessary lines. Dialogs use the overlay and one restrained elevation treatment, not nested outlined cards. Examples and settings labels should describe their function directly, without promotional slogans.

`--ui-accent` is a **fill**, paired with `--ui-accent-ink`. Links use `--ui-accent-text` and `--ui-accent-text-hover`. Legacy `--color-accent` remains text-only; filled legacy controls use `--color-accent-fill` / `--color-accent-contrast` / `--color-accent-fill-hover`. Semantic danger/success/warning/info colors remain distinct from branding. `.ui-surface`, `.ui-notice`, `.ui-tag`, `.ui-stack` and `.ui-inline` are small layout/state utilities, not a second component layer.

Theme state lives in `stores/theme.ts`: `light`, `dark`, `system`; `initializeTheme()` handles live system changes and returns listener cleanup. Transitions use short token durations and honor reduced motion. Feedback must also be visible without animation; do not invent execution percentages.

## Interactive reference and verification

Run `npm run dev`, then open **http://127.0.0.1:5173/ui.html**. The standalone gallery uses the actual controls and theme state but has no backend, model, file or credential operations. Its examples are explicitly illustrative. It is a development entry, not an additional app route or production settings page.

Use `python scripts/verify.py quick` while editing and `full` before handoff. Library tests cover native behavior, field descriptions, focus and dialog portals; token tests check light/dark text contrast. These tests do not replace visual checks at desktop/narrow widths or real desktop IPC acceptance.

### Maintaining shared controls

Use a production primitive whenever its semantics match. Keep page composition and layout local. Introduce a shared component when callers need the same behavior or an accessibility contract warrants a single implementation. Add its real API to the gallery and check the corresponding desktop page in both themes. The gallery imports the production Markdown renderer and reading stylesheet. Sample actions affect only preview state.
