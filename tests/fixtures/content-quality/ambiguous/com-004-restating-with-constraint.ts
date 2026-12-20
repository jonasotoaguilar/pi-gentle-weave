// retry count value, capped because the server resets idle connections
const retryCountValue = lookupRetryCountValue();

export function loadRetry(): number {
  return retryCountValue;
}

declare function lookupRetryCountValue(): number;
