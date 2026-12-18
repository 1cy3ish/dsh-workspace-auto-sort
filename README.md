# dsh-workspace-auto-sort

Automatically sorts [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) workspaces by recent usage.

## Features

- **Initial sort on activation**: Sorts existing workspaces by their latest `assistant/message` timestamp across their sessions (falling back to session `createdAt` or workspace `updatedAt` when a workspace has no replies yet).
- **Instant bump on user message**: Moves a workspace to the top immediately when you send a `user/message` in a root session.
- **No flicker on click or background runs**: Clicking/opening sessions and background assistant replies do not trigger reordering, so concurrent busy workspaces never fight for the top slot.
- **Root sessions only**: Ignores subagent and side-chat sessions.

## Installation

Install this directory as a local bundle in DeepSeek Harness (**Plugins** > **Add plugin** > select this folder).

## License

MIT
