const escape = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export type LoginPage = { readonly action: string; readonly client: string; readonly resource: string; readonly error?: string | undefined };

/** The one page a person sees: who asks, for which server, and the test user's sign-in. */
export const loginPage = ({ action, client, resource, error }: LoginPage): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in: OAuth test server</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; margin: 0; background: #f5f5f4; color: #1c1917; }
main { max-width: 26rem; margin: 10vh auto; background: #fff; padding: 2rem; border-radius: 12px; box-shadow: 0 1px 4px rgb(0 0 0 / 0.08); }
h1 { font-size: 1.25rem; margin: 0 0 0.5rem; }
p { margin: 0 0 1rem; color: #57534e; }
label { display: block; margin: 0.75rem 0 0.25rem; font-weight: 600; }
input { width: 100%; box-sizing: border-box; padding: 0.6rem; font: inherit; border: 1px solid #d6d3d1; border-radius: 8px; }
button { margin-top: 1.25rem; width: 100%; padding: 0.7rem; font: inherit; font-weight: 600; border: 0; border-radius: 8px; background: #1c1917; color: #fff; cursor: pointer; }
.error { color: #b91c1c; }
small { display: block; margin-top: 1.5rem; color: #78716c; }
</style>
</head>
<body>
<main>
<h1>Sign in to the OAuth test server</h1>
${action === "" ? "" : `<p><strong>${escape(client)}</strong> asks to call <strong>${escape(resource)}</strong> as you.</p>`}
${error === undefined ? "" : `<p class="error" role="alert">${escape(error)}</p>`}
${
  action === ""
    ? ""
    : `<form method="post" action="${escape(action)}">
<label for="username">User name</label>
<input id="username" name="username" autocomplete="username" required autofocus>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in and allow</button>
</form>`
}
<small>A test server for trying OAuth sign-in. It has one user and keeps nothing.</small>
</main>
</body>
</html>
`;
