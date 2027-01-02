// What the builder and the reviewer are told about a user interface, following Chrome's Modern Web Guidance:
// https://developer.chrome.com/docs/modern-web-guidance
const PATTERNS = 'semantic HTML; accessibility, such as names for controls, keyboard use, visible focus and enough contrast; the popover attribute and the dialog element instead of scripted stand-ins; modern CSS for layout and states; no legacy hacks or polyfills that the supported browsers do not need; nothing that makes the Core Web Vitals worse';

export const BUILD_GUIDANCE = `- This repository has a user interface. When you change it, follow Chrome's Modern Web Guidance: use the modern-web-guidance skill before you write HTML, CSS or code for the browser, if you have that skill. In any case keep to this: ${PATTERNS}. What the repository says about its supported browsers and its design comes first.`;

// The reviewer runs without skills, so it gets the points themselves.
export const REVIEW_GUIDANCE = `Hold what the change adds or changes in the user interface to Chrome's Modern Web Guidance: ${PATTERNS}. Refuse a clear breach of these. What was there before, and what the repository asks for in its supported browsers and design, is no reason to refuse.`;
