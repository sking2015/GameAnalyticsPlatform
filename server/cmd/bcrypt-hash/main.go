package main

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/crypto/bcrypt"
	"golang.org/x/term"
)

func main() {
	password, err := readPassword()
	if err == nil && (len(password) == 0 || len(password) > 72) {
		err = fmt.Errorf("password must be 1 to 72 UTF-8 bytes")
	}
	if err == nil {
		hash, hashErr := bcrypt.GenerateFromPassword(password, 12)
		clear(password)
		if hashErr == nil {
			fmt.Println(string(hash))
			return
		}
		err = hashErr
	}
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

func readPassword() ([]byte, error) {
	fd := int(os.Stdin.Fd())
	if term.IsTerminal(fd) {
		fmt.Fprint(os.Stderr, "Password: ")
		password, err := term.ReadPassword(fd)
		fmt.Fprintln(os.Stderr)
		return password, err
	}
	line, err := bufio.NewReader(io.LimitReader(os.Stdin, 75)).ReadString('\n')
	if err != nil && err != io.EOF {
		return nil, err
	}
	return []byte(strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")), nil
}
