/**
 * Post-login Action: inject the non-standard claims the backend requires.
 *
 * The RulesLawyer API does NOT read standard OIDC claims — jwt.strategy.ts
 * rejects any token without `user_email`, and keeps the local User's name, email
 * and username in sync with these claims. Auth0 will not emit these bare
 * (non-namespaced) names unless this Action adds them. They are set on the
 * ACCESS token (the token the API validates); bare names are accepted there for
 * a custom API but would be silently dropped from ID tokens.
 *
 * See ruleslawyer-backend/Documentation/AUTH0_TENANT_SETUP.md §2.
 */
exports.onExecutePostLogin = async (event, api) => {
  // The backend identifies users by email alone, so an unverified email would
  // let someone sign up as another person's address and inherit their account,
  // permissions and badges. Refuse to issue a token until it's verified.
  // The frontend looks for the `email_not_verified` prefix to show its
  // /verify-email page (ruleslawyer-frontend/lib/auth-callback.ts); keep them in
  // sync. The rest is for apps that show the message as is.
  if (!event.user.email || event.user.email_verified !== true) {
    api.access.deny(
      'email_not_verified: Please verify your email address before signing in. Check your inbox for the verification link.',
    );
    return;
  }

  api.accessToken.setCustomClaim('user_email', event.user.email);
  api.accessToken.setCustomClaim('user_name', event.user.name);
  // Saved to User.username. Social sign-ins such as Google have none.
  api.accessToken.setCustomClaim('user_username', event.user.username);
};
