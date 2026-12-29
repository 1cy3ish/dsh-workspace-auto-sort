# dsh-workspace-auto-sort

Automatically sorts [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) workspaces by recent usage.

## Features

- **Initial sort on activation**: Sorts existing workspaces by their latest `assistant/message` timestamp across their sessions (falling back to session `createdAt` or workspace `updatedAt` when a workspace has no replies yet).
- **Instant bump on user message**: Uses the Host's `api-session/activity` event to move a workspace to the top when you send a message in a root session. Messages sent during the initial scan take priority over history.
- **No flicker on click or background runs**: Clicking/opening sessions and background assistant replies do not trigger reordering, so concurrent busy workspaces never fight for the top slot.
- **Root sessions only**: Ignores subagent and side-chat sessions.

## Installation

DSH version range: `^0.3.0-rc.2 || ^0.4.0-rc.2`. No build or version exemption is needed.

Install this directory as a local bundle in DeepSeek Harness (**Plugins** > **Add plugin** > select this folder).

The plugin reads session event metadata locally and saves the workspace order through DSH. Disabling it stops further sorting without undoing the saved order.

## Tests

Run `npm test` with Node.js 20 or newer. Tests use an in-memory registry and never change your profile.

## License

MIT
