// Internal request composition only. Root attaches these library-owned Set-Cookie
// values to its no-store response; browser body never receives SDK user/token.
export async function verifyEntryWithCookies(
  store: { verify(input: {challengeId:string;code:string}):Promise<"verified"|"unavailable"|"uncertain"> },
  activation: {takeCommittedCookies(challengeId:string):readonly string[];discardCookies(challengeId:string):void},
  input: {challengeId:string;code:string},
): Promise<{outcome:"verified"|"unavailable"|"uncertain";cookies:readonly string[]}> {
  const challengeId=input.challengeId;
  try {
    const outcome=await store.verify({...input});
    if(outcome!=="verified")return {outcome,cookies:[]};
    const cookies=activation.takeCommittedCookies(challengeId);
    return cookies.length?{outcome,cookies}:{outcome:"uncertain",cookies:[]};
  } finally { activation.discardCookies(challengeId); }
}
