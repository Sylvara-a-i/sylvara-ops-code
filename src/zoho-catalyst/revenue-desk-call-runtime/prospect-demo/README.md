# Private plumbing role-play

Use this offline exercise to review the fictional office handoff with a Sylvara operator.
The sample runs in Node 24. It has no HTTP entry point, model, line, operator session,
customer configuration, connected system or persistent store. The only shared material
is the [practice catalog](../sales-demo/visit-scenarios.js). Keep this exercise out
of the operator packages and any externally reachable service.

## Walkthrough

For the numbered menu, open a local PowerShell terminal at the repository root and run
`node src/zoho-catalyst/revenue-desk-call-runtime/prospect-demo/try-sample.js`.
Press a single digit without Enter. Use **0** to leave, **8** for a real service request
or **9** for an emergency. All three end the exercise. This offline sample cannot send help.
Use fictional choices only. Piped input and redirected output are disabled.

From the repository root in PowerShell, run the focused checks and a complete example.

```powershell
Set-Location src/zoho-catalyst/revenue-desk-call-runtime
node --test --test-isolation=none sales-demo/prospect-demo.test.js sales-demo/try-sample.test.js
node -e "const s = require('./prospect-demo/role-play').startSample(); console.log(s.view().message); for (const key of 'start drain inside opening accept end discuss after_hours room office human'.split(' ')) console.log(s.choose(key).message)"
```

For a step at a time, run `node` from the same directory. Only use the sample's
fixed choices. Never enter personal information or real shop details.

```js
const sample = require('./prospect-demo/role-play').startSample()
sample.view()
sample.choose('start')
sample.choose('heater')
sample.choose('inside')
sample.choose('full')
sample.choose('end')
sample.choose('decline')
```

Each screen includes a `step`, `message` and `choices` mapping category keys to labels.
Pass one displayed key to `choose`. An outcome includes an illustrative `office` note
with a reason, service area assessment, dispatcher, status and next step.
Only a selected example includes `office.sampleWindow`. It creates no appointment.

| Try | Check |
| --- | --- |
| Choose a drain inside the area, then the callback-only test and a correction. | Two calls leave one dispatcher request. No visit is booked. |
| Choose a sales pitch. | The office can review the flag. It never becomes a callback by default. |
| Choose a drain, then an opening. Change to an existing visit. | The earlier window disappears. The dispatcher checks arrival without creating another request. |
| Try a full Friday, unavailable schedule, declined time or lost opening. | Ask for a callback or a person. Neither happens automatically. No time is confirmed. |
| Ask for a person during a water heater estimate. | Keep the job and any known service area. Discard an offered time. No transfer occurs. |
| End the role-play and decline the separate discussion. | No question about the shop follows. The exercise closes. |
| Agree to discuss coverage using fictional answers. | Identify a gap in current coverage, capacity and who returns calls. Check the schedule that fits the gap. |
| Choose a covered or full shop. | The questions stop. Keep the existing setup or wait for capacity. |
| Choose an uncertain answer or no callback owner. | A person can review the missing fact. No test is recommended. |
| Choose the human option. | Return the device to the presenter. The exercise cannot book a meeting, send a message or enroll anyone. |

The free Revenue Leak Test is optional and covers callbacks only. The Friday job
book is a separate illustration. A qualified shop can discuss service directly.
Daytime overflow always gives staff the first chance. For combined hours,
check daytime overflow independently and choose who answers first after closing.
For after hours, around-the-clock or custom hours, check whether Sylvara or the
team answers first. Test each approved busy or no-answer handoff separately,
including both when either can trigger it. Keep the detailed setup with the
operator. A schedule choice here never verifies or changes a phone line.

## Stop and scope

Choose `exit` or close Node to stop. Real service and emergency choices also end
the exercise immediately. Unknown keys or extra inputs close the exercise.
One Node process allows one active exercise, three starts per minute and three
requests per exercise. Changing a request consumes an attempt. Each view or choice
checks the two-minute deadline. The sample does not keep a transcript or carry
job details into the optional discussion. Discard prior screens after each step.

Sylvara owns this original, illustrative draft for internal review. Only the synthetic
checks above support its behavior. It has no approval for public use or outreach.
The process limits reset on restart. A telephone route would need separate approval
and independent evidence of isolation, disclosure, cost controls, shutdown and recovery.
Keep meeting scheduling manual. A future sales calendar would require its own
approval, prospect permission, time zone, slot choice, conflict check and independent
readback before anyone could claim a meeting.
