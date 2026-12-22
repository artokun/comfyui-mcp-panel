# Component state and external edits

Every operation a new panel control offers must have a serializable representation.
Use one mutation path for the control and the agent. Render the control from that
state. For an action such as adding a timeline segment, change the underlying
timeline first. A DOM click, a text node or a private array alone cannot serve as
the saved value.

Document the writable input and any derived controls. Direct writes to a derived
control should identify the input that owns the state. For example, edit the full
`timeline_data` value on LTX Director to update its editor and derived fields.

Test a user edit and an external edit, then inspect the saved workflow and the
compiled prompt where applicable. Reopen the workflow and verify that both the
editor and the model agree. Include a failure case where the display changes
but the serialized state does not.

## Check a direct widget write

Request the check **on the initial write**. The opt-in runs the target node's
workflow serializer and the widget's prompt serializer, which may execute
extension code. It does not compile the full graph, queue a job or save a file.

```json
{"node_id": 4, "widget": "text", "value": "morning fog", "verify_serialization": true}
```

In the `panel_set_widget` reply, `applied` acknowledges the live edit.
Inspect `set.serialization.workflow` and `set.serialization.prompt` separately.

| Result | Meaning |
| --- | --- |
| `matched` | The serializer returned the edited scalar. |
| `previous` | The serializer returned the prior value despite the live edit. |
| `different` | The serializer produced another value. Check for deliberate transformations such as prompt expansion. |
| `conflict` | The workflow's named and positional widget values disagree. |
| `omitted` | The standard widget field is absent or excluded. A component might persist it elsewhere. |
| `linked` | A linked input controls the prompt. Inspect its source. |
| `unknown` | The serializer could not be read reliably. |

The check targets one uniquely named direct scalar widget. Promoted, duplicate,
composite, deferred and component-specific write paths may have no report or
return `unverified`. A missing report also occurs on older panels. Treat either
case as unverified. Inspect the component's documented state path before any
further edit. A later extension or graph transformation can still change the
final file or render.

The state rule comes from @seanmcmagic's examples in
[comfyui-mcp issue 2360](https://github.com/artokun/comfyui-mcp/issues/2360).
