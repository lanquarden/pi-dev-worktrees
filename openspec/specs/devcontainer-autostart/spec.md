# devcontainer-autostart Specification

## Purpose

Define opt-in project configuration and runtime behavior for automatic devcontainer targeting.

## Requirements

### Requirement: Project autostart SHALL require explicit opt-in

The extension SHALL keep devcontainer autostart inactive unless the selected project file contains a JSON object with `"autoStart": true`.

#### Scenario: No autostart file

- **WHEN** neither supported autostart file exists
- **THEN** the extension does not activate devcontainer targeting automatically

#### Scenario: Explicit opt-in

- **GIVEN** the selected autostart file contains `{ "autoStart": true }`
- **WHEN** the session starts
- **THEN** the extension attempts to activate devcontainer targeting

#### Scenario: Explicit opt-out

- **GIVEN** the selected autostart file contains `{ "autoStart": false }`
- **WHEN** the session starts
- **THEN** the extension does not activate devcontainer targeting automatically

### Requirement: Autostart file discovery SHALL use the devcontainer root

The extension SHALL check `<devcontainerRoot>/.devcontainer/devcontainer-autostart.json` before `<devcontainerRoot>/devcontainer-autostart.json`. The first existing file SHALL win. The extension SHALL NOT search parent directories.

#### Scenario: Preferred file exists

- **GIVEN** both supported files exist
- **WHEN** the extension resolves project autostart
- **THEN** it reads the file in `.devcontainer`

#### Scenario: Preferred file is inactive or invalid

- **GIVEN** both supported files exist
- **AND** the file in `.devcontainer` is inactive or invalid
- **WHEN** the extension resolves project autostart
- **THEN** it does not read the root-level fallback

#### Scenario: External-worktree mode

- **GIVEN** extension-owned worktrees are disabled
- **WHEN** the extension resolves project autostart
- **THEN** it resolves both candidate paths from the exact session cwd

### Requirement: Global capability configuration SHALL override project autostart

When global `devcontainer.enabled` is `false`, the extension SHALL NOT read project autostart configuration or perform container operations.

#### Scenario: Global capability disabled

- **GIVEN** project autostart is enabled
- **AND** global `devcontainer.enabled` is `false`
- **WHEN** the session starts
- **THEN** no devcontainer discovery, generation, probe, or lifecycle operation occurs

### Requirement: Autostart SHALL validate configuration before side effects

Before it generates an override or starts a process, the extension SHALL require a readable devcontainer config that parses as a JSONC object.

#### Scenario: Missing devcontainer config

- **GIVEN** project autostart is enabled
- **AND** no supported devcontainer config exists
- **WHEN** the session starts
- **THEN** the extension performs no container operation and emits one warning

#### Scenario: Invalid devcontainer config

- **GIVEN** project autostart is enabled
- **AND** the selected devcontainer config is malformed or is not an object
- **WHEN** the session starts
- **THEN** the extension creates no generated container artifact and emits one warning

### Requirement: Autostart SHALL use normal activation behavior

Autostart SHALL reuse a responsive container. If no responsive container exists, it SHALL start one with the existing `/devcontainer on` behavior.

#### Scenario: Responsive container exists

- **GIVEN** project autostart is enabled
- **AND** a container for the devcontainer root responds
- **WHEN** the session starts
- **THEN** the extension enables targeting without starting another container

#### Scenario: Container does not exist

- **GIVEN** project autostart is enabled
- **AND** no container for the devcontainer root responds
- **WHEN** the session starts
- **THEN** the extension starts the container in the background and marks targeting as starting

### Requirement: The extension SHALL observe background startup

The extension SHALL observe the startup outcome after manual or automatic activation.

#### Scenario: Startup succeeds

- **WHEN** the startup log reports success
- **THEN** the extension records the reported container details and marks targeting as ready

#### Scenario: Startup fails

- **WHEN** the startup log reports an error
- **THEN** the extension disables targeting, preserves the startup log, and emits one warning

### Requirement: Concurrent sessions SHALL share one startup

The extension SHALL use an atomic lock under the devcontainer root. Concurrent sessions SHALL observe the same startup instead of replacing each other's containers.

#### Scenario: Another startup owns the lock

- **GIVEN** another session owns the startup lock
- **WHEN** project autostart runs
- **THEN** the extension waits for that startup outcome without generating an override, stopping a container, or starting another process

### Requirement: Manual off and stop SHALL apply to the current runtime

When project autostart is active, `/devcontainer off` and `/devcontainer stop` SHALL prevent targeting for the current runtime. A later `session_start` SHALL evaluate project autostart again.

#### Scenario: New runtime after off

- **GIVEN** project autostart is enabled
- **AND** the user disabled targeting in the previous runtime
- **WHEN** a new session runtime starts
- **THEN** the extension attempts automatic activation again
