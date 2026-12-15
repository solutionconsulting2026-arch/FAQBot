# Ambient Flow JSON builder

Write a short spec → generate an importable flow → paste it in **⋮ › Upload Flow Json** → **Save**.

```bash
python3 build_flow.py specs/service_faq_agent.json
```

## Spec

| Key | Meaning |
|---|---|
| `name` | Flow name |
| `root` | Orchestrator (`ai.agent.ambient`): `role`, `systemMessage`, `starterPrompts` |
| `agents[]` | Specialist sub-agents (`ai.agent.tool`): `name`, `systemMessage`, `askUser`, `tools[]` |

Tool kinds: `fetch`, `create`, `update`, `rag`, `email`. Each LLM node and all edges are generated.

| Kind | Required keys |
|---|---|
| `fetch` | `itemType`, `filters {ApiName: value}`, `outputFields [[Label, ApiName]]` |
| `create` | `itemType`, `layout [Text, Id]`, `fields {ApiName: value}` |
| `update` | `itemType`, `itemId`, `fields {ApiName: value}` |
| `rag` | `ragSource` |
| `email` | `to` (subject/body are `$ai()`) |

Dynamic values: `={{$ai('FieldName')}}`. Add `"approval": true` to any tool for human-in-the-loop.

Known item types: `6` Lead · `7` Account · `9` Case · `43` Meeting · `100007` Holding.

## After import

1. Re-select the OpenAI connection on each LLM node (and SMTP on Send Email): import strips connections on new node IDs.
2. Pick the correct layout on any `create` tool where the layout id is `0`.
3. Check field API names against your instance.
