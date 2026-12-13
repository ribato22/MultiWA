import { ExtractJwt } from 'passport-jwt';

/**
 * The access token in a request's `Authorization` header, as the JWT guard reads it: the scheme in any case, any spaces
 * after it. Read it with this, never by hand. Its own module: the socket gateway reads it too, and the JWT strategy's
 * imports lead back to the gateway.
 */
export const extractToken = ExtractJwt.fromAuthHeaderAsBearerToken();
