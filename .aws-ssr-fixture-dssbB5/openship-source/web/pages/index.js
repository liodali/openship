
export function getServerSideProps({ query }) { return { props: { name: String(query.name) } }; }
export default function Page({ name }) { return <main>{name}</main> }
