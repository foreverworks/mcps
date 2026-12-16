# @foreverworks/mcp-atlassian

## 0.1.0

The first release. Your assistant can search and read your Jira issues and
Confluence pages through Atlassian's own official MCP server, from clients and
scripts that cannot sign in to Atlassian themselves: `getAccessibleAtlassianResources`,
`atlassianUserInfo`, `getConfluenceContent`, `searchConfluence`, `getJiraIssue`,
`listJiraIssueComments`, `searchJiraIssuesUsingJql`, `discover`, `executeRead` and
`search`, all `read`, forwarded exactly as Atlassian answers them. The server holds
one sign-in to your Atlassian account, refreshes it by itself (Atlassian's refresh
tokens rotate, so one refresh runs at a time and the new pair is saved before it is
used), and serves those tools to every client that presents the server's own token.
It asks only for read and search permissions by default. Setting `ATLASSIAN_ACCESS`
to `write` also asks for write permissions and offers `createJiraIssue`,
`editJiraIssue`, `transitionJiraIssue`, `addOrEditJiraIssueComment`,
`createConfluenceContent`, `updateConfluenceContent` and `executeWrite`, all `write`:
what they write appears under the signed-in person's name. `begin_authorization`,
`complete_authorization` and `refresh_grant` (`write`) connect the account and prove
the refresh works; they change only what the server holds. `health` is `read` and
says when the stored grant lacks a permission the access needs. `executeDestructive`
is never offered. No tool is `money`. An organisation's admin can block this client,
and some calls can use the site's Rovo credits.
