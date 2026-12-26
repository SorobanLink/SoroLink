#![no_std]

use soroban_sdk::{contract, contractimpl, Env, String};

/// A minimal Soroban contract that greets a caller by name.
#[contract]
pub struct HelloWorld;

#[contractimpl]
impl HelloWorld {
    /// Returns a greeting for the provided `name`.
    ///
    /// # Arguments
    /// * `name` - The name to greet.
    ///
    /// # Returns
    /// A `String` of the form `"Hello, <name>!"`.
    pub fn hello(env: Env, name: String) -> String {
        let mut greeting = String::from_str(&env, "Hello, ");
        greeting.append(&name);
        greeting.append(&String::from_str(&env, "!"));
        greeting
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{Env, String};

    #[test]
    fn test_hello() {
        let env = Env::default();
        let contract_id = env.register(HelloWorld, ());
        let client = HelloWorldClient::new(&env, &contract_id);

        let name = String::from_str(&env, "Soroban");
        let result = client.hello(&name);

        assert_eq!(result, String::from_str(&env, "Hello, Soroban!"));
    }

    #[test]
    fn test_hello_empty_name() {
        let env = Env::default();
        let contract_id = env.register(HelloWorld, ());
        let client = HelloWorldClient::new(&env, &contract_id);

        let name = String::from_str(&env, "");
        let result = client.hello(&name);

        assert_eq!(result, String::from_str(&env, "Hello, !"));
    }
}