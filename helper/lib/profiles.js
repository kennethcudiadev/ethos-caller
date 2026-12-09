import { PLAN_SCOPE } from "./constants.js";

export function emptyState() {
  return { version: 1, activeProfileId: null, profiles: [] };
}

export function activeProfile(state) {
  if (!state?.activeProfileId) return null;
  return state.profiles.find((profile) => profile.profileId === state.activeProfileId) || null;
}

export function rememberConnectedProfile(state, profileId) {
  return { ...state, rememberedProfileId: profileId || null };
}

export function isRememberedProfile(state, profileId) {
  return Boolean(profileId) && state?.rememberedProfileId === profileId;
}

export function publicStatus(profile) {
  if (!profile) {
    return {
      signedIn: false,
      planUsageGranted: false,
      usingChatgptPlan: false,
      accountLabel: null,
      profileId: null,
      canReconnect: false,
      renewable: false,
      expiresAt: null,
    };
  }
  const signedIn = Boolean(profile.accessToken || profile.refreshToken);
  const planUsageGranted = signedIn && profile.planUsageGranted === true && scopeGranted(profile);
  return {
    signedIn,
    planUsageGranted,
    usingChatgptPlan: planUsageGranted,
    accountLabel: profile.email || (profile.subject ? "ChatGPT account" : null),
    profileId: profile.profileId || null,
    canReconnect: Boolean(profile.clientId),
    renewable: Boolean(profile.refreshToken),
    expiresAt: signedIn ? profile.expiresAt || null : null,
  };
}

function scopeGranted(profile) {
  return String(profile.scopes || "").split(/\s+/).includes(PLAN_SCOPE);
}

export function upsertProfile(state, profile) {
  const profiles = state.profiles.filter((item) => item.profileId !== profile.profileId);
  profiles.push(profile);
  return {
    version: 1,
    hostId: state.hostId || null,
    activeProfileId: profile.profileId,
    rememberedProfileId: state.rememberedProfileId || null,
    profiles,
  };
}

export function clearTokens(state, profileId) {
  return {
    ...state,
    profiles: state.profiles.map((profile) => {
      if (profile.profileId !== profileId) return profile;
      return {
        profileId: profile.profileId,
        clientId: profile.clientId,
        subject: profile.subject || null,
        email: profile.email || null,
        name: profile.name || null,
        scopes: "",
        planUsageGranted: false,
        accessToken: null,
        refreshToken: null,
        idToken: null,
        expiresAt: null,
        earliestRefreshAt: null,
      };
    }),
  };
}
