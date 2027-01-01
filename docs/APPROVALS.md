# Approving capabilities and enforcing approval in CI

`verlo review` derives a readable view of what a program can do. A human saves that view with `verlo review --approve <file|dir>`, which writes `verlo.approved`.

## Enforcement

| Situation | Result |
|---|---|
| A lockfile exists and the program stays within its approved view | Pass |
| The program adds capabilities or changes a route's handler or permissions | `E900_EXCEEDS_APPROVED_VIEW` |
| A lockfile exists but does not list this file | `E901_APPROVAL_REQUIRED` |
| No lockfile, ordinary local check | Pass with a `W901_NO_APPROVAL` warning on stderr |
| No lockfile, `check --project <dir>` or `--require-approved` | `E901_APPROVAL_REQUIRED` |
| The lockfile is malformed | Fail; the file is not ignored |

Verlo looks for `verlo.approved` beside the source file and then in parent directories, up to the Git repository root. Files are matched by their path relative to the lockfile. Passing `--approved <lockfile>` can also compare a differently named copy of the same module, as the examples do.

`verlo build`, `verlo run`, and `verlo serve` enforce existing approvals too, and accept `--require-approved` and `--approved <lockfile>`. `verlo review --approve` refuses to approve a program that fails verification. If a program fails static verification, `verlo check` reports those verification errors first. `--no-approval` skips the approval check for debugging and prints a warning; it cannot be combined with `--require-approved`.

## CI default

Use project mode as the default CI check:

~~~bash
verlo check --project src
~~~

Or require approval for every Verlo command in the job by setting:

~~~yaml
env:
  VERLO_REQUIRE_APPROVED: "1"
~~~

This repository's [CI workflow](../.github/workflows/ci.yml) runs the strict check on both approved examples and confirms that their expanded variants fail. Other standalone examples are ordinary language tests and do not all have lockfiles.

The broken and expanded variants inside the examples are intentional teaching fixtures. Check those example applications by naming the application file rather than the whole example directory.

## Require human review with CODEOWNERS

The compiler cannot tell whether a human or an agent ran `verlo review --approve`. Enforce that decision in the repository:

1. Copy the [CODEOWNERS template](templates/CODEOWNERS) to `.github/CODEOWNERS` and replace the owner with a human maintainer or team:

~~~text
verlo.approved @your-org/security-reviewers
/.github/CODEOWNERS @your-org/security-reviewers
/.github/workflows/ @your-org/security-reviewers
~~~

2. Protect the default branch with a branch protection rule or ruleset. Require pull requests, require review from Code Owners, and make the `verlo check --project` job a required status check. A CODEOWNERS file alone does not block merges.
3. Do not give coding agents permission to approve pull requests, bypass branch protection, or push directly to the protected branch.
4. When a pull request changes `verlo.approved`, inspect the capability diff before approving. Project-mode CI fails if the lockfile is deleted.

This repository assigns those files to its maintainer in [`.github/CODEOWNERS`](../.github/CODEOWNERS). Repository administrators still need to enable the corresponding branch protection.
