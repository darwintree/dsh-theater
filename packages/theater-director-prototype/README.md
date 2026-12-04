# @darwintree/dsh-theater-director-prototype

Experimental standalone prototype of the **Meta-Agent (Director) → Sub-agent (Characters)** Theater model with **zero custom Theater Session events** and **strict orthogonality to `@darwintree/dsh-stage`**.

## Design Summary

- **Director** is an ordinary DSH Agent Session mounted with the `director-prototype` preset (`./presets/director-prototype.patch.yml`).
- **Characters** are independent DSH Agent Sessions spawned dynamically via `spawn_character`, each isolated with its own persona and domain tools (`think`, `speak`, `act`, `perceive`).
- **World-arbitrated visibility**: Characters express attempts/actions without knowing about message delivery or the Director; `speak`, `act`, and `perceive` call `exec.concludeTurn()` to hand control cleanly back to the Director.
- **Zero custom Session events**:
  - Character roster is reconstructed from settled successful `spawn_character` calls in the Director Session.
  - Pending deliveries for a Character are reconstructed on `invoke_character(id)` from settled successful `forward` and `deliver` calls since that Character's previous `invoke_character(id)`.
  - `forward` uses deterministic `characterId:tN:M` entry refs so the Director passes through valid utterances without rewriting content.
  - Native model CoT (`reasoning`) is excluded from Director push/pull views by default; explicit text and all tool calls/results remain transparent to the Director.

## Director Tools

- `spawn_character({ id, systemPrompt, tools?, model? })`
- `invoke_character({ characterId })`
- `forward({ ref, to })`
- `deliver({ to, content, kind? })`
- `inspect_character({ characterId, limit? })`
