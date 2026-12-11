# Implementation workflow

Follow this workflow for both `implement` and `implement-spec` in this repository.

## Start

1. Start implementation only when the repository owner explicitly asks you to implement a GitHub issue and supplies its number.
2. Read the issue and its linked requirements.
3. Create a separate branch from `main`. For `implement-spec`, use that branch as the integration branch for the specification.
4. Include the relevant GitHub issue number in every commit.
5. Ask the owner if the work requires a material decision outside the agreed scope.

## Review and open a pull request

1. Commit the implementation before reviewing it. Review the committed changes against `main`.
2. Fix and commit confirmed findings. Repeat the review for the affected areas.
3. Prepare the description using the [`pr` skill](https://github.com/mattpocock/skills/blob/5beb35b040e3de97e54fa9e386d7e42d15c295c2/skills/engineering/pr/SKILL.md). Describe the changes, verification evidence, merge risk, and review findings.
   Write the title and description of every pull request in Russian. Translate template headings into Russian. Before opening the pull request, check the language of the title and description.
4. Open one pull request per ticket for `implement`. Open one pull request for the entire specification for `implement-spec`.
5. Hand the pull request off to the owner for merging. Follow the [pull request rules](pull-requests.md).

## After the owner merges

1. Confirm in GitHub that the pull request was merged.
2. Close the completed tickets in the tracker. Follow the [issue tracker instructions](issue-tracker.md).
3. Remove the branches and worktrees created for this implementation. Preserve any unrelated changes before cleanup.
