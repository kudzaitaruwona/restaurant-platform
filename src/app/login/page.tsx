import type { Metadata } from "next";
import { Suspense } from "react";
import { StatusPage } from "../status-page";
import { SignIn } from "./sign-in";

export const metadata: Metadata = { title: "Sign in" };

export default function LoginPage({ searchParams }: PageProps<"/login">) {
  return (
    <StatusPage
      title="Sign in"
      actions={
        <Suspense>
          <SignIn audience="staff" searchParams={searchParams} />
        </Suspense>
      }
    >
      Use the email your restaurant has for you.
    </StatusPage>
  );
}
