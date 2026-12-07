# Agent guidance

This is a Node.js/TypeScript home automation service controlling a battery and two wallboxes through MQTT.

- **Automation behavior:** Read [docs/automation-rules.md](docs/automation-rules.md) before changing or reviewing charging modes, power allocation, priority, battery targets, or grid protection. It defines intended behavior; implementation may differ.
- **Architecture:** Read [docs/architecture.md](docs/architecture.md) when locating code or changing service interactions, scheduling, or application lifecycle.
- **Development:** Read [docs/development.md](docs/development.md) before setting up, running, or validating the application.
- **Formatting:** After editing TypeScript, run `npx biome format --write` on the changed files. Review the result for a blank line between top-level declarations and functions, and between distinct blocks of logic; Biome does not add those blank lines.
- **Date and time:** Read the [Temporal conventions](docs/development.md#date-and-time) before adding, changing, or reviewing date/time types or logic.
- **Configuration and monitoring:** Read [docs/operations.md](docs/operations.md) when changing environment settings, MQTT connectivity, HTTP endpoints, or metrics.

## Agent skills

### Issue tracker

Issues and specs live as local markdown files under `.scratch/<feature-slug>/`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` at the repo root and `docs/adr/`). See `docs/agents/domain.md`.

