# Axo agent guidance and tool coverage

The still-needed skills are active in [`.agents/skills/`](../../.agents/skills/).
Their 134 original files, licenses and relative links are preserved unchanged.
See [skill sources](../../.agents/skills/SOURCES.md) for provenance.

The person clarified that skills may stay when actual tools have not replaced
their capabilities. None of the 11 reviewed skill families is fully replaced:
release tools do not decide consent or verify every device, and static checks do
not replace contextual SwiftUI, concurrency or performance work. The earlier
blanket archive is therefore reversed; this directory is now just this index.

The [coverage report](../../.semguard/guidance-coverage.md) distinguishes the tested
clipboard guard, existing tools/tests and remaining skill responsibilities.
SemGuard and its Pi integration stay enabled; a matching lint rule is not evidence
that an entire skill has become unnecessary. Both `AGENTS.md` delivery policies
remain unchanged. No personal/global skills or built-in instructions are modified.
