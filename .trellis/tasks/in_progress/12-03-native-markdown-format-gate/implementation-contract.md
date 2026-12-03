# Native Markdown gate implementation

This component contract implements only the Trellis work packages 1.1–1.3 in the user-approved root task `12-03-codex-paseo-rendering-recurrence` (root contract revision `df5cf8c8dd90b2d5d7b0243271d93a452fe0699c60761e1c45be55359c4778d8`). The component cannot publish or install the candidate based on that implementation authorization alone.

## 实施步骤

- [ ] 1. Add the read-only checker and preview; gate native preflight and accept against current bound files. Verify rejection, preservation, and rebind.
- [ ] 2. Enable only at fresh init, preserve the setting across update, and exercise packed assets in isolated projects. Stop before publication until the reviewed candidate and route are authorized.

## 验收覆盖

| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |
| --- | --- | --- | --- | --- | --- |
| A1/A4/A6 | 1.1–1.2 | Trellis | Markdown CLI and native phase integration tests | Failed original, unchanged literals, correct save/rebind | Acceptance of a bad or stale artifact |
| A5/A6 | 1.3 | Trellis | Native init and update against packed assets | Default on for fresh, unchanged choice for existing | Old project opt-in drift or missing packaged assets |
