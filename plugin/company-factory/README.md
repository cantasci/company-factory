# company-factory

One plugin: company-factory 0.1.0 + Deliver Floor (081a352) + Ruflo 3.84.2, installed and updated together.

## Use

In the git repository the work is for:

1. `/company-factory:start <what you want done>`: Ruflo advises, company-factory shows a signed plan.
2. `/company-factory:approve` (or `/company-factory:reject <why>`): on approval Deliver Floor starts the job.
3. When Deliver Floor's plan is ready, `/company-factory:approve` (or `:reject <what to change>`) again: the decision is bound to its plan files and its test command is pinned for company-factory's own test run.
4. `/company-factory:status` at any time. Deliver Floor's own questions are answered with `/company-factory:answer`.

See runtime/ for the safety layer, NOTICE and licenses/ for the bundled projects.
