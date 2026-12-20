// retry count value
const retryCountValue = lookupRetryCountValue();

export function loadRetry(): number {
  return retryCountValue;
}

declare function lookupRetryCountValue(): number;
