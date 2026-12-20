# Bulk teacher invitations

Section Heads can generate 1–100 invitations per request in Teachers Management. IDs start at TCH001 (or above the highest existing TCH-number username). Existing teacher accounts keep their usernames. New sequential IDs are reserved and never reused by this feature. A failed batch can leave gaps.

Privately distribute the one-time activation code for each ID. Codes expire after 24 hours, are stored only as SHA-256 hashes, and are shown only at creation/regeneration. Teachers select Activate teacher account on the login screen, enter their ID/code/name and create a password of at least 10 characters. The new account has no class permissions until a Section Head assigns classes in Teachers Management. Pending/expired codes can be regenerated; revocation is permanent. Activated accounts are managed through existing teacher controls.

## Teacher ID Directory

Section Heads can open Settings → Teacher ID Directory to search by ID or name, filter by account status, and view current class access. The directory includes existing accounts, pending invitations and retired IDs. Names and class assignments are read from current user records, so changes made in Teachers Management automatically appear after refresh. Activation codes are never returned by the directory. No extra migration is needed beyond 0009.

## Deployment order

1. Review and test this branch. Back up production D1 before migration.
2. In the backend directory, run npm install, npx wrangler login, then npx wrangler d1 migrations list school-attendance-db --remote.
3. Apply the additive migration: npx wrangler d1 migrations apply school-attendance-db --remote.
4. Deploy the Worker from this reviewed commit: npm run deploy.
5. Merge the reviewed PR to main to publish web and Android builds via the existing workflows. The Android publishing workflow now runs only on main.
6. Verify with a test invitation and non-production teacher before distributing codes. If production uses a different Worker configuration, verify the target before deploying.

Never paste activation codes, API tokens or real student information into public issues or logs. No Cloudflare credentials are required in GitHub for the manual deployment.
