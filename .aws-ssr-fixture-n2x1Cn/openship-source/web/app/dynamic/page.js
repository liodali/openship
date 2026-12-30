
export const dynamic = "force-dynamic";
export default async function Page({ searchParams }) { return <article>{(await searchParams).name}</article> }
