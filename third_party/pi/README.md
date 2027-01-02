# Pi continuation patch (historical)

`resume-turn.patch` was prepared for older Pi SDKs that did not expose a way to resume an
interrupted turn. Current Axo uses Pi's public custom-message API with `display: false`,
`deliverAs: "followUp"` and `triggerTurn: true` instead ([RFD0081](../../docs/rfds/RFD0081-hidden-restart-continuation.md));
no private Pi SDK patch is required.

The patch and its upstream MIT license remain for reference only. They are not applied,
installed or published by Axo's build, and an unmodified host SDK is supported.
