/** Whether a short request or reply is in Spanish, for the host's own fixed sentences. */
export const spanish = (s: string) =>
    /[¿¡ñáéíóú]|\b(?:qué|cuántos|tengo|agenda de|trabajadores|calendario|mañana|hoy|hola|reuniones|dime|muéstrame|habilidades|recuerdas|herramientas|puedes|correos?|ayer|buzón|recordatorios|memoria|tienes|ejemplos|viernes|martes|lunes|jueves|domingo|vivo|mi ciudad|mi nombre|mi direcci[oó]n|mi domicilio|me llamo|buenos d[ií]as|buenas|como estas|que tal|como te va)\b/iu.test(
        s
    );

/** Requests for silence. The voice client has the same list in `apps/web/src/hearing.ts`. */
export const asksForSilence = (s: string) =>
    /^(?:(?:ok|okay|hey|tars|please|no|por favor) )*(?:stop|stop (?:it|talking)|never ?mind|forget it|cancel(?: that| it)?|(?:be )?quiet|shut up|enough|para|basta|ya basta|ya está|olvídalo|cancela|silencio|cállate)(?: (?:tars|please|por favor))*$/u.test(
        (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')
    );
