# Pit Wall — Design Contract

- **Purpose**: Race control ops room for Jira admins/EMs. Primary decision: *"Which agent change do I approve or revert?"*
- **Tone**: Dense, quiet, native Atlassian Design System (light + dark via `await view.theme.enable()`).
- **One memorable element**: Timing Tower (`460px` left column, tabular mono numerals, `200ms` FLIP reorder). Everything else quiet.
- **Zero-Slop Bans**: No raw hex, no gradients, no glow, no glassmorphism, no stats-first cards, no invented numbers, no emoji icons (`@atlaskit/icon` only), no colour-only status.

## Flag Tokens (Colour + Icon + Text Label)
| RaceFlag | Bold (4px stripe / chip) | Subtle (row tint) | Text | Lozenge |
|---|---|---|---|---|
| `GREEN` (OK) | `color.background.success.bold` | `color.background.success` | `color.text.success` | `success` |
| `YELLOW` (Needs review) | `color.background.warning.bold` | `color.background.warning` | `color.text.warning` | `moved` |
| `RED` (Needs review) | `color.background.danger.bold` | `color.background.danger` | `color.text.danger` | `removed` |
| `BLACK` (Suspended) | `color.background.neutral.bolder` + `color.text.inverse` | `color.background.neutral` | `color.text` | `default` |

## 5 UI States
1. **Loading**: Fixed-width skeleton rows (no layout shift).
2. **Empty**: `"Track is clear. No agent activity in the last 24h."` + admin-only `"Seed demo"`.
3. **Error**: Cause + fix (`"Could not load telemetry. Check Jira connection and retry."`).
4. **Partial**: Honest lag (`"Last edit 3h ago"`).
5. **Permission**: Read-only + cause + fix (`"You need Edit permission on SCRUM-12 to revert this. Ask a project admin."`).

## Keyboard & Motion
- `J`/`K` move queue selection, `A` approve and `D` deny the selected hold (both open a confirm modal), `R` revert selected violation (opens confirm modal), `Esc` close panel/modal.
- Hit areas `>= 40x40px`, visible focus, `aria-live="polite"` (`assertive` only on `BLACK`).
- Motion: `transform` & `opacity` only; `prefers-reduced-motion: reduce` -> opacity-only `<=200ms`.
