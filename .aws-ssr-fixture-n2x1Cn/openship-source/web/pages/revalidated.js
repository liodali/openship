
export function getStaticProps() { return { props: {}, revalidate: 30 }; }
export default function Page() { return <main>revalidated by Next</main> }
