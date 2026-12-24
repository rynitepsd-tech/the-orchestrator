# Design guide

How the desktop app should look and behave, so a new screen fits without asking. The
structure owes a lot to [T3 Code](https://github.com/pingdotgg/t3code): a quiet black
canvas, prose first, and controls that stay out of the way until you need them.

## Principles

1. **The answer is the loudest thing on screen.** Everything the agent did to get there
   (tools, reasoning, notes) sits one step back: smaller, grey, one line, expandable.
2. **One place per fact.** If the sidebar shows a state, the header does not repeat it.
   If the dock asks a question, the transcript only records that it was asked.
3. **Colour means something.** Nothing is coloured for decoration.
4. **Say what a control costs or risks, where it is chosen.** Full access, fast mode and
   isolated worktrees explain themselves in their own menu.

## Colour

| Token | Meaning |
|---|---|
| `--accent`, `--accent-text`, `--accent-soft` | The primary agent, and the one main action on a screen |
| `--teal`, `--teal-soft` | Advisors, and nothing else |
| `--warn` | Waiting for you, or needs care |
| `--danger` | Failed, refused, destructive |
| `--ok` | Finished, added, connected |
| `--text`, `--text-muted`, `--text-faint` | Content, supporting text, metadata |

Blue and teal come from the app icon: a blue hub with teal satellites. `OrbitMark` is that
icon as a glyph, and spinning it is the app's only "working" indicator.

Charts use the same roles: the primary agent in `--accent`, advisors in `--teal`, subagents in
`--text-faint`, the last two mixed a little towards `--bg` so that the primary leads.

Both themes are defined once each in `styles/tokens.css`. Components never test the theme;
`lib/theme.ts` resolves the preference to `data-theme` on `<html>`. Every text token keeps at
least 4.5:1 contrast on every surface token.

## Surfaces

- The canvas is one flat colour. Hairlines (`--border`) divide the columns; there are no
  shadows on anything that does not float.
- Cards (`.outcome-card`, settings groups) are a hairline and a 12px radius, with no fill and
  never nested inside another card. Prefer spacing and a rule to a box.
- Only things above the page get blur and shadow: popovers, dialogs, the find bar.
- Radii: 5 small chips, 7 to 8 controls, 12 cards and menus, 16 dialogs, 18 the composer.

## Type

System font throughout, monospace only for code, paths in code and commands. 14.5px for
prose, 13 to 13.5px for interface text, 12 to 12.5px for metadata. Nothing smaller than 11px.
Weights 400, 500 and about 600. Sentence case everywhere: no uppercase labels, no letter
spacing. Numbers that change or line up use tabular figures.

## Layout

- Each column owns its own 48px header strip, so dividers run the full height of the window.
- Prose and the composer share one measure (`--measure`), centred.
- The window can be 900 by 600. Labels fold to icons, by container query, before anything
  wraps or clips.

## Building blocks

Use these before writing anything new. They live in `components/ui/` and `styles/ui.css`.

| Need | Use |
|---|---|
| Icon | `components/icons.tsx` (one import point over lucide). Never emoji or glyph characters |
| Button | `.btn` with `.btn-primary`, `.btn-danger`, `.btn-ghost`, `.small`; `.icon-btn` for icon-only |
| Text field, search | `.input`; `.search` around an icon and an `.input` |
| Choose one | `Select`, field or ghost. Never a native `<select>`: it cannot explain its options |
| Choose one of two to five, always visible | `.segmented` with `.seg` |
| On or off, applied at once | `<input type="checkbox" role="switch">` |
| Actions | `Menu` with `MenuItem` |
| Anything else anchored | `Popover` |
| Dialog | `Modal` |
| Tooltip | A plain `title`. `TooltipLayer` draws it |
| Status, count, tag | `.dot`, `.badge`, `.chip` |
| Problem with a next step | `.banner` with `.banner-body` and `.banner-actions` |
| Nothing here yet | `.empty` |
| Copy | `CopyButton` |
| Time | `RelativeTime` |
| Project, model maker | `ProjectTile`, `ProviderIcon` |
| What a session wants or is doing | `sessionStatus` in `lib/sessionStatus.tsx`, so every list agrees |

## Words

Plain sentences in sentence case. Say what happens, not how it is built: "Asleep to free
memory", not "Hibernated". Buttons are verbs and name their object when it is not obvious.
Errors say what went wrong and what to do next.

## Interaction

- Every control works from the keyboard and shows a focus ring. Icon-only controls have a
  `title`.
- Escape closes the topmost thing only. Popovers stop the event so it does not also stop the
  running agent.
- Motion is short (100 to 160ms), only fades and small moves, and is off under
  `prefers-reduced-motion`.
