// requestRetries counts ALL attempts in teleproto, including the initial request.
export const clientOptions = {
    connectionRetries: 2,
    requestRetries: 1,
    floodSleepThreshold: 0,
    deviceModel: 'AIANT Monitor',
    appVersion: '0.1.0'
};
