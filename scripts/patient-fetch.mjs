import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";

// Node allows each address 250 ms by default, which is less than one lost packet costs.
setDefaultAutoSelectFamilyAttemptTimeout(3000);

const NOT_CONNECTED = ["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT", "ECONNREFUSED", "ENETUNREACH", "EAI_AGAIN"];

function neverConnected(error) {
  const cause = error?.cause;
  return NOT_CONNECTED.includes(cause?.code) || (cause?.errors ?? []).some((e) => NOT_CONNECTED.includes(e.code));
}

/**
 * fetch() for unreliable networks. It tries again only if no connection was made, so a request
 * that may have reached the server is never sent twice.
 */
export async function patientFetch(url, init) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetch(url, init);
    } catch (error) {
      if (attempt === 5 || !neverConnected(error)) throw error;
      console.log(`..  could not connect, trying again (${attempt} of 4)`);
    }
  }
}
