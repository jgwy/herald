// The agent's and the owner's names and the time zone from the deployment profile (GET /api/auth/status), for the brand
// line, login text and every time shown (the browser's own zone until the status arrives).
export const brand = { agent: 'Herald', owner: '', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
export const setBrand = (s: { agent?: string; owner?: string; timeZone?: string }) => {
  if (s.agent) brand.agent = s.agent;
  if (s.owner) brand.owner = s.owner;
  if (s.timeZone) brand.timeZone = s.timeZone;
};
export const tagline = () => `${brand.owner ? brand.owner + '的' : ''}个人智能体`;
