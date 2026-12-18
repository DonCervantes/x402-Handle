# Security Policy

## Reporting a vulnerability

Please do not report security vulnerabilities in public issues, pull requests,
or discussions.

Report them privately through GitHub Security Advisories:

1. Go to https://github.com/DonCervantes/x402-Handle/security/advisories/new
   (or the repository's **Security** tab -> **Report a vulnerability**).
2. Include a description of the issue, affected paths or components, steps to
   reproduce, and any potential impact.

If private vulnerability reporting is not enabled on the repository, ask the
maintainer (@DonCervantes) to enable it or to provide a private contact channel
before sharing details.

## Scope

This policy covers the Flovia repository, including the TypeScript workspaces
under `apps/*` and `packages/*` and the Soroban contract under
`contracts/soroban-registry`. Payment, signing, and key-handling code is
considered high priority.

## Handling

The maintainer will acknowledge the report, investigate, and coordinate a fix
and disclosure timeline with the reporter. Please allow time for a fix before
public disclosure.
