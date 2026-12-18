# Repository hardening (maintainer-only)

These settings belong to the GitHub repository, not to files in the tree. A pull
request can document them but cannot apply them; a repository admin must run
them after this PR merges.

## 1. Re-enable all workflows

All workflows were in `disabled_manually` state. Re-enable them with the GitHub
CLI (requires admin/write access):

```sh
for wf in \
  ci.yml \
  deploy-lightsail-develop.yml \
  deploy-lightsail-main.yml \
  deploy-lightsail-shared.yml \
  deploy-vercel-main.yml \
  deploy-vercel-pr.yml; do
  gh workflow enable "$wf" --repo DonCervantes/x402-Handle
done
```

Verify with:

```sh
gh workflow list --all --repo DonCervantes/x402-Handle
```

The deploy workflows also need their repository secrets/variables
(`VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, AWS/Lightsail deploy
credentials) to be configured before they can succeed.

## 2. Protect `main`

Using the GitHub CLI (requires admin):

```sh
gh api --method PUT repos/DonCervantes/x402-Handle/branches/main/protection \
  --input - <<'EOF'
{
  "required_status_checks": {
    "strict": true,
    "contexts": ["Verify"]
  },
  "enforce_admins": false,
  "required_pull_request_reviews": {
    "required_approving_review_count": 1,
    "dismiss_stale_reviews": true
  },
  "restrictions": null,
  "required_linear_history": false,
  "allow_force_pushes": false,
  "allow_deletions": false
}
EOF
```

`Verify` is the CI job name in `.github/workflows/ci.yml` (workflow `CI`).

Or via **Settings -> Branches -> Add branch protection rule** for `main`:

- Require a pull request before merging, with at least 1 approval.
- Require status checks to pass before merging, and select `Verify`.
- Do not allow force pushes.
- (Recommended) Do not allow deletions.

## 3. Dependabot alerts / private reporting

- Dependabot version updates are configured in `.github/dependabot.yml`.
- Enable **Settings -> Code security -> Dependabot alerts** and **Private
  vulnerability reporting** so `SECURITY.md`'s advisory link works.
