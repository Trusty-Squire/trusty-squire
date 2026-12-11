<p align="center">
  <a href="https://trustysquire.ai" target="_blank" rel="noopener noreferrer">
    <img width="84" height="84" src="https://raw.githubusercontent.com/Trusty-Squire/trusty-squire/main/apps/web/public/logo-400.png" alt="Trusty Squire" />
  </a>
</p>

<h1 align="center">@trusty-squire/skill-schema</h1>

<p align="center"><strong>The learned-skill schema for Trusty Squire's zero-touch browser runtime.</strong></p>

The MCP client and registry share this Zod schema for learned skills, which capture browser onboarding steps for replay.

## Install

```bash
npm install @trusty-squire/skill-schema
```

## Validate a skill

`parseSkill` validates unknown input against `SkillSchema` and returns a typed `Skill`. Use `SkillSchema.safeParse` to handle validation errors without throwing. `validateReplayGraph` checks for structural replay problems such as waiting for an email code the recorded steps never request.

```ts
import { parseSkill, validateReplayGraph } from "@trusty-squire/skill-schema";

const replayCheck = validateReplayGraph(parseSkill(raw));
```

The package also exports failure classification, payment-candidate binding, service slug helpers, and vault-fetch validators.

## License

MIT
