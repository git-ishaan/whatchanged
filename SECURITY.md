# Security policy

## Reporting a vulnerability in whatchanged

Please **do not** open a public issue. Use GitHub's private vulnerability reporting: on the repository, go to **Security → Report a vulnerability**. You'll get a reply within a week.

Especially welcome: archives that escape the in-memory reader or exhaust memory, inputs that make whatchanged execute package code, ways to hide a capability from the scanner, and issues with the Action's token use.

## Found a malicious package with whatchanged?

Report it to the registry first (on npm: the package page → **Report malware**, or security@npmjs.com) and to the maintainer if they may have been compromised. Please don't name a maintainer publicly before they and the registry have had a chance to respond.

## Scope

whatchanged downloads tarballs from the npm registry you choose, checks them against their published integrity hash, and reads them in memory. It never extracts them to disk, never runs their code and never runs install scripts. The CLI makes no other network requests. The GitHub Action also calls the GitHub REST API with the workflow token, only for the repository it runs in.

## Supported versions

Security fixes are released for the latest minor version.
